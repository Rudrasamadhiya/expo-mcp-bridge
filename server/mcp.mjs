// MCP server: exposes the connected app to AI agents (Claude Code, Cursor,
// Antigravity, ...) as a small set of tools. Responses are kept short on
// purpose: text outlines instead of screenshots, and action tools return the
// updated screen so the agent needs fewer round trips.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { Hub } from './hub.mjs';
import { pressKey, KEYS } from './adb.mjs';

const { version: VERSION } = createRequire(import.meta.url)('../package.json');
const log = (...a) => process.stderr.write('[expo-mcp-bridge] ' + a.join(' ') + '\n');

const target = {
  ref: z.string().optional().describe('Element ref from app_snapshot or an action\'s changes, e.g. "e4" (most reliable). A ref keeps pointing at the same element across snapshots for as long as that element is on screen, so you do not need to re-snapshot after each action.'),
  testID: z.string().optional().describe('The element\'s testID prop, e.g. "login-button".'),
  text: z.string().optional().describe('Visible label or placeholder; exact match first, then case-insensitive contains.'),
};
const TARGET_NOTE = 'Pick the element with exactly one of ref, testID or text.';
const after = {
  snapshot: z.boolean().optional().describe('Report the screen after the action (default true). Set false to save tokens.'),
  full: z.boolean().optional().describe('Return the full screen outline instead of only what changed (default false).'),
};
const RETURNS_ACTION = 'Returns a confirmation, what changed on screen ("+" added, "-" removed, "~" same element in a new state, e.g. a switch that flipped or an input with new text), and any new JS errors or failed network requests the action caused.';

// MCP tool annotations: tell clients what a tool does to the world.
const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const act = (o = {}) => ({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, ...o });

function text(s) {
  return { content: [{ type: 'text', text: s }] };
}

function fail(err) {
  return { content: [{ type: 'text', text: 'Error: ' + (err?.message || String(err)) }], isError: true };
}

function formatScreen(s) {
  if (s.unchanged) return 'Screen unchanged.';
  if (s.diff != null) return 'Changes (+ added, - removed, ~ changed):\n' + s.diff;
  return 'Screen:\n' + s.text;
}

function formatAction(res, done = 'done') {
  const parts = [done];
  if (res.failedStep) parts[0] = `Stopped at step ${res.failedStep.index} (${res.failedStep.action}): ${res.failedStep.error}`;
  if (res.snapshot) parts.push(formatScreen(res.snapshot));
  if (res.errors) parts.push('New errors:\n' + res.errors.join('\n'));
  if (res.failedRequests) parts.push('Failed requests:\n' + res.failedRequests.join('\n'));
  return text(parts.join('\n'));
}

function wrap(fn) {
  return async (args) => {
    try { return await fn(args || {}); } catch (err) { return fail(err); }
  };
}

const fmtTime = (t) => new Date(t).toISOString().slice(11, 23);

/** Register the app_* and device_* tools on an MCP server, backed by a connected Hub. */
export function registerAppTools(server, hub) {

  // ---------- connection and reading the screen ----------
  server.registerTool('app_status', {
    title: 'App connection status',
    description: 'Check whether the Expo / React Native app is connected and on which device. Call this first in every session. '
      + 'Waits up to about 6 s for the app to (re)connect. Returns one line per connected app: name, platform and OS version, Expo Go or dev build, window size and Expo SDK; the active one is marked with *. '
      + 'If nothing is connected it returns setup steps (add <AgentBridge /> to the app, same Wi-Fi or adb reverse) instead of failing. Read-only.',
    inputSchema: {},
    annotations: READ,
  }, wrap(async () => {
    if (!hub.current) {
      await hub.waitForDevice(6500); // longer than the app's 2s max reconnect backoff
      if (!hub.current) return text(hub.notConnectedHelp());
    }
    const list = [...hub.devices.values()].map((d) => {
      const i = d.info || {};
      return `${d === hub.current ? '* ' : '  '}${d.id}: ${i.app} — ${i.platform} ${i.osVersion}${i.expoGo ? ' (Expo Go)' : ''}, window ${i.window}, sdk ${i.sdk || '?'}`;
    });
    return text('Connected:\n' + list.join('\n'));
  }));

  server.registerTool('app_snapshot', {
    title: 'Screen outline',
    description: 'Read the current screen as a compact text outline: buttons, inputs (with values), switches, text and lists, indented by nesting, each actionable element tagged with a ref like [e3] and its testID. '
      + 'This is the cheapest way to see the app and the source of refs for app_tap, app_type, app_scroll and app_toggle. Use it instead of app_screenshot unless you need pixels, and instead of app_layout unless you need positions. Read-only.',
    inputSchema: { maxLines: z.number().int().positive().optional().describe('Truncate the outline after this many lines (default 400).') },
    annotations: READ,
  }, wrap(async ({ maxLines }) => {
    const r = await hub.call('snapshot', { maxLines });
    return text(r.text);
  }));

  server.registerTool('app_layout', {
    title: 'Element positions and sizes',
    description: 'List elements on the current screen with their position and size in dp (window coordinates), font size and scroll content height, one per line: role "label" [ref] x,y wxh fsN. '
      + 'Use it to check layout: overlaps, alignment, text that is too small, content cut off. For acting on the screen app_snapshot is cheaper. Read-only.',
    inputSchema: { limit: z.number().int().positive().optional().describe('Max elements to list (default 250).') },
    annotations: READ,
  }, wrap(async (a) => {
    const r = await hub.call('layout', a, 30000);
    const lines = r.items.map((i) => `${i.role}${i.label ? ' "' + i.label + '"' : ''}${i.ref ? ' [' + i.ref + ']' : ''} ${i.x},${i.y} ${i.w}x${i.h}${i.fontSize ? ' fs' + i.fontSize : ''}${i.contentH ? ' content' + i.contentH : ''}`);
    return text(`window ${r.window.w}x${r.window.h}\n` + lines.join('\n'));
  }));

  server.registerTool('app_screenshot', {
    title: 'Screenshot',
    description: 'Take a JPEG screenshot of the app (needs react-native-view-shot in the app). Use it only for visual questions (colours, images, spacing, how it looks); app_snapshot is far cheaper for finding and acting on elements. '
      + 'Returns the image, or with saveTo writes the file on this computer and returns only its path (no image tokens; overwrites an existing file). fullScroll stitches the whole scroll view into one tall image. Read-only for the app.',
    inputSchema: {
      maxWidth: z.number().int().positive().optional().describe('Image width in pixels (default 400). Larger costs more tokens.'),
      quality: z.number().positive().max(1).optional().describe('JPEG quality 0.1-1 (default 0.6).'),
      saveTo: z.string().optional().describe('Path of a .jpg file on this computer to write instead of returning the image; folders are created.'),
      area: z.enum(['auto', 'window']).optional().describe('"auto" (default) the visible screen; "window" the whole window including modals and overlays.'),
      fullScroll: z.boolean().optional().describe('Capture the entire content of the main scroll view as one tall image (default false).'),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, wrap(async ({ saveTo, fullScroll, ...a }) => {
    if (fullScroll) {
      const s = await hub.call('capture_scroll', a, 60000);
      const info = `content ${s.contentH}dp tall, viewport ${s.viewport.w}x${s.viewport.h} at y=${s.viewport.y}`;
      if (!saveTo) return { content: [{ type: 'text', text: info }, { type: 'image', data: s.base64, mimeType: 'image/jpeg' }] };
      const file = path.resolve(saveTo);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(s.base64, 'base64'));
      return text(`Saved ${s.width}x${s.height} JPEG (full scroll, ${info}) to ${file}`);
    }
    const r = await hub.call('screenshot', a, 20000);
    if (saveTo) {
      const file = path.resolve(saveTo);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(r.base64, 'base64'));
      return text(`Saved ${r.width}x${r.height} JPEG (${r.area || 'window'}) to ${file}`);
    }
    return { content: [{ type: 'image', data: r.base64, mimeType: r.mime }] };
  }));

  // ---------- acting on the app ----------
  server.registerTool('app_batch', {
    title: 'Run several actions',
    description: 'Run up to 30 actions in order in one call: the fastest way to fill a form or walk a known flow. Each step is {action, ...the same arguments as that tool}, where action is "tap", "type", "scroll", "toggle", "navigate", "wait" or "dismiss_keyboard". '
      + 'Example: [{action:"type", testID:"email", value:"a@b.co"}, {action:"tap", text:"Sign in"}, {action:"wait", text:"Welcome"}]. '
      + 'Stops at the first failing step and says which. Steps can submit forms or trigger app actions, same as the single tools. ' + RETURNS_ACTION.replace('a confirmation', 'a confirmation (screen reported once, at the end)'),
    inputSchema: {
      steps: z.array(z.object({ action: z.enum(['tap', 'type', 'scroll', 'toggle', 'navigate', 'wait', 'dismiss_keyboard']).describe('Which action this step runs.') }).passthrough()).min(1).max(30)
        .describe('Steps to run in order; each also carries that action\'s own arguments (ref/testID/text, value, direction, path, ...).'),
      ...after,
    },
    annotations: act({ destructiveHint: true }),
  }, wrap(async (a) => {
    const r = await hub.call('batch', a, 60000 + a.steps.length * 5000);
    return formatAction(r, `Ran ${a.steps.length} steps.`);
  }));

  server.registerTool('app_tap', {
    title: 'Tap',
    description: 'Press a button or other pressable element by calling its onPress (or onLongPress), like a finger tap. ' + TARGET_NOTE + ' '
      + 'The press runs the app\'s own handler, which may submit, delete or send data, so check what a button does before pressing anything irreversible. '
      + 'For switches use app_toggle; for text fields use app_type. ' + RETURNS_ACTION,
    inputSchema: { ...target, long: z.boolean().optional().describe('Long-press (onLongPress) instead of a tap (default false).'), ...after },
    annotations: act({ destructiveHint: true }),
  }, wrap(async (a) => formatAction(await hub.call('tap', a), 'Tapped.')));

  server.registerTool('app_type', {
    title: 'Type into an input',
    description: 'Set the text of a TextInput, firing onChangeText like real typing (no keyboard needed). Replaces the current text unless append=true. ' + TARGET_NOTE + ' (text matches the placeholder or label.) '
      + 'submit=true also fires onSubmitEditing, which may submit the form. ' + RETURNS_ACTION,
    inputSchema: {
      ...target,
      value: z.string().describe('Text to put in the input.'),
      append: z.boolean().optional().describe('Add to the end of the current text instead of replacing it (default false).'),
      submit: z.boolean().optional().describe('Fire onSubmitEditing afterwards, like pressing Enter (default false).'),
      ...after,
    },
    annotations: act({ idempotentHint: true }),
  }, wrap(async (a) => formatAction(await hub.call('type', a), 'Typed.')));

  server.registerTool('app_scroll', {
    title: 'Scroll',
    description: 'Scroll a ScrollView, FlatList or SectionList to reveal more content. Without a target it scrolls the first scrollable view on screen. '
      + '"down"/"up"/"left"/"right" move by one page (about 70% of the screen); "top"/"bottom" jump to the start or end. Only moves the view, changes no data. ' + RETURNS_ACTION,
    inputSchema: {
      ...target,
      direction: z.enum(['down', 'up', 'left', 'right', 'top', 'bottom']).optional().describe('Where to go (default "down": reveals content below).'),
      amount: z.number().min(1).optional().describe('Distance in pixels for down/up/left/right (default about 70% of the screen).'),
      ...after,
    },
    annotations: act(),
  }, wrap(async (a) => formatAction(await hub.call('scroll', a), 'Scrolled.')));

  server.registerTool('app_toggle', {
    title: 'Flip a switch',
    description: 'Change a Switch by calling its onValueChange: flips it, or sets it to value when given (setting a value is idempotent). ' + TARGET_NOTE + ' '
      + 'The app\'s handler runs, so the setting may be saved immediately. For buttons use app_tap. ' + RETURNS_ACTION,
    inputSchema: { ...target, value: z.boolean().optional().describe('Desired state: true = on, false = off (default: flip the current state).'), ...after },
    annotations: act(),
  }, wrap(async (a) => formatAction(await hub.call('toggle', a), 'Toggled.')));

  server.registerTool('app_navigate', {
    title: 'Go to a screen',
    description: 'Jump straight to a screen: an expo-router path like "/settings" or "/product/42" (needs router passed to <AgentBridge />), or a full deep link "myapp://…". '
      + 'Pushes the screen onto the stack; replace=true swaps the current one. Faster than tapping through menus; changes no data. ' + RETURNS_ACTION,
    inputSchema: {
      path: z.string().describe('expo-router path ("/settings") or full deep link URL.'),
      replace: z.boolean().optional().describe('Replace the current screen instead of pushing a new one (default false; keeps the back stack shallow).'),
      ...after,
    },
    annotations: act({ idempotentHint: true }),
  }, wrap(async (a) => formatAction(await hub.call('navigate', a), 'Navigated.')));

  server.registerTool('app_wait', {
    title: 'Wait for text',
    description: 'Wait until some text or a testID appears on screen, or disappears with gone=true (spinners, loading states, toasts). Cheaper than polling app_snapshot. Give text or testID. '
      + 'Read-only. Returns how long it took and the screen; returns an error if the timeout passes first.',
    inputSchema: {
      text: z.string().optional().describe('Text to wait for (case-insensitive, contains).'),
      testID: z.string().optional().describe('testID to wait for.'),
      gone: z.boolean().optional().describe('Wait for it to disappear instead (default false).'),
      timeout: z.number().int().positive().optional().describe('Max milliseconds to wait (default 5000, max 30000).'),
    },
    annotations: READ,
  }, wrap(async (a) => {
    const r = await hub.call('wait', a, (a.timeout || 5000) + 5000);
    return text(`Condition met after ${r.ms}ms.` + (r.snapshot ? '\n' + formatScreen(r.snapshot) : ''));
  }));

  server.registerTool('app_dismiss_keyboard', {
    title: 'Hide the keyboard',
    description: 'Hide the on-screen keyboard (Keyboard.dismiss). Use it after app_type when the keyboard covers a button you need to tap or a screenshot should show the full screen. '
      + 'Typed text is kept and nothing is submitted; to submit a field use app_type with submit=true instead. Inside app_batch use the step {action:"dismiss_keyboard"}. Returns a confirmation.',
    inputSchema: {},
    annotations: act({ idempotentHint: true }),
  }, wrap(async () => { await hub.call('dismiss_keyboard'); return text('Keyboard dismissed.'); }));

  // ---------- debugging ----------
  server.registerTool('app_logs', {
    title: 'Console logs and errors',
    description: 'Read console output and JavaScript errors captured inside the app (the last 300 entries, each cut to 2000 chars), one per line: time LEVEL message, then a cursor. '
      + 'Use it to debug crashes, red screens and unexpected behaviour; for failed API calls use app_network. Action tools already report new errors they cause, so call this for the full context. '
      + 'Pass that cursor as since next time to see only new entries. Read-only unless clear=true, which empties the captured logs and network requests (the app itself is unaffected).',
    inputSchema: {
      level: z.enum(['log', 'info', 'warn', 'error', 'debug']).optional().describe('"error" = errors only, "warn" = warnings and errors, "log"/"info"/"debug" = only that level (default: everything).'),
      search: z.string().optional().describe('Only entries whose message contains this text (case-sensitive).'),
      since: z.number().int().optional().describe('Only entries after this cursor (the "cursor" value from a previous call).'),
      limit: z.number().int().positive().optional().describe('Max entries, newest kept (default 50).'),
      clear: z.boolean().optional().describe('Empty the captured logs and network requests after reading (default false).'),
    },
    annotations: READ,
  }, wrap(async (a) => {
    const r = await hub.call('logs', a);
    const lines = r.logs.map((l) => `${fmtTime(l.t)} ${l.level.toUpperCase()} ${l.msg}`);
    return text((lines.join('\n') || '(no logs)') + `\ncursor: ${r.last}`);
  }));

  server.registerTool('app_network', {
    title: 'Network requests',
    description: 'List HTTP requests the app made through fetch or XMLHttpRequest (the last 150), one per line: time METHOD url -> status or error, duration; optionally with truncated request and response bodies. Ends with a cursor for since. '
      + 'Use it to debug failing API calls, slow requests or wrong payloads; for JavaScript errors and console output use app_logs. Read-only. Requests made by native modules outside fetch/XHR (e.g. image loading) are not captured.',
    inputSchema: {
      failedOnly: z.boolean().optional().describe('Only requests that failed or returned 4xx/5xx (default false).'),
      search: z.string().optional().describe('Only requests whose URL contains this text.'),
      since: z.number().int().optional().describe('Only requests after this cursor (from a previous call).'),
      limit: z.number().int().positive().optional().describe('Max requests, newest kept (default 30).'),
      bodies: z.boolean().optional().describe('Include truncated request and response bodies (default false; can be long).'),
    },
    annotations: READ,
  }, wrap(async (a) => {
    const r = await hub.call('network', a);
    const lines = r.requests.map((q) => {
      let s = `${fmtTime(q.t)} ${q.method} ${q.url} -> ${q.error || q.status || 'pending'} ${q.ms}ms`;
      if (a.bodies) {
        if (q.reqBody) s += `\n  req: ${q.reqBody}`;
        if (q.resBody) s += `\n  res: ${q.resBody}`;
      }
      return s;
    });
    return text((lines.join('\n') || '(no requests)') + `\ncursor: ${r.last}`);
  }));

  server.registerTool('app_eval', {
    title: 'Run JavaScript in the app',
    description: 'Run JavaScript inside the running app and return the result as JSON (promises are awaited). Pass an expression ("RN.Dimensions.get(\'window\')") or statements ending with return. `bridge` (the agent bridge) and `RN` (react-native) are in scope. '
      + 'Development builds only; the app can turn it off with allowEval={false}. The code runs with the app\'s full access, so it can change app state or storage: prefer the other tools and use this for inspection.',
    inputSchema: { code: z.string().describe('JavaScript expression, or statements with a return.') },
    annotations: act({ destructiveHint: true }),
  }, wrap(async (a) => text((await hub.call('eval', a)).value)));

  server.registerTool('app_reload', {
    title: 'Reload the JS bundle',
    description: 'Reload the app\'s JavaScript bundle, like pressing r in Metro, and wait up to 90 s for it to reconnect. Use after changing code when Fast Refresh did not pick it up. '
      + 'In-memory state (form input, navigation stack) is reset; stored data is kept. Returns "Reloaded and reconnected" or why it did not happen.',
    inputSchema: {},
    annotations: act({ idempotentHint: true }),
  }, wrap(async () => {
    const before = await hub.waitForDevice(6500);
    if (!before) throw new Error(hub.notConnectedHelp());
    const since = (await hub.call('logs', { limit: 1 })).last;
    await hub.call('reload');
    // a fresh bundle can take 30s+ to build after `expo start --clear`
    const d = await hub.waitForNewDevice(before, 90000);
    if (d) return text('Reloaded and reconnected.');
    let hint = '';
    if (hub.current === before) {
      const warn = await hub.call('logs', { level: 'warn', since, search: 'Cannot connect to Metro', limit: 1 }).catch(() => null);
      const earlier = await hub.call('logs', { level: 'warn', search: 'Cannot connect to Metro', limit: 1 }).catch(() => null);
      if (warn?.logs?.length || earlier?.logs?.length) hint = ' The app lost its connection to Metro (was Metro restarted?), so it cannot reload itself: shake the phone and tap Reload.';
    }
    return text('Reload did not happen within 90s; the app is still running the old code.' + (hint || ' Check the Metro terminal for bundling errors, or reload manually.'));
  }));

  server.registerTool('device_key', {
    title: 'Press a hardware key (Android)',
    description: `Press a hardware or system key on an Android phone or emulator through adb (needs USB debugging or wireless debugging; iOS is not supported). Keys: ${Object.keys(KEYS).join(', ')}. `
      + '"back" is the Android back button, "home" leaves the app (it keeps running), "power" turns the screen off. Nothing is deleted. Returns a confirmation.',
    inputSchema: {
      key: z.enum(Object.keys(KEYS)).describe('Which key to press.'),
      repeat: z.number().int().min(1).max(20).optional().describe('Press it this many times (default 1), e.g. volume_down x5.'),
    },
    annotations: act(),
  }, wrap(async ({ key, repeat }) => { await pressKey(key, repeat || 1); return text(`Pressed ${key}${repeat > 1 ? ' x' + repeat : ''}.`); }));

}

export async function startServer() {
  const hub = new Hub({ log });
  await hub.start();
  const server = new McpServer({ name: 'expo-mcp-bridge', version: VERSION });
  registerAppTools(server, hub);

  const transport = new StdioServerTransport();
  await server.connect(transport);
  log(`MCP server ready (v${VERSION})`);

  const shutdown = () => { hub.close(); process.exit(0); };
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
