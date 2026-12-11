#!/usr/bin/env node
// Tau command line.
//
//   tau serve            start the hub: many persistent Pi sessions on one port
//   tau --help
import os from "node:os";
import crypto from "node:crypto";
import { createHub } from "../hub/hub.mjs";

const HELP = `Tau — browser UI for the Pi coding agent

Usage:
  tau serve [options]     Start the Tau hub

The hub keeps Pi sessions running without a terminal, shows several sessions
side by side, and serves them all on one port. Each session is a headless
"pi --mode rpc" process; Pi TUIs that already run the Tau extension appear in
the same dashboard.

Options:
  --port <n>            Port to listen on (default 3000, env TAU_HUB_PORT)
  --host <addr>         Address to bind (default 127.0.0.1, env TAU_HUB_HOST)
  --token <secret>      Access token (env TAU_HUB_TOKEN). Required for a
                        non-loopback --host; one is generated if omitted.
  --allowed-host <name> Another name the hub may be opened under, such as a
                        domain or a tunnel (repeatable, env TAU_ALLOWED_HOSTS).
                        Loopback and this machine's own addresses always work.
  --pi-bin <path>       Pi executable or its .js entry (default "pi", env TAU_PI_BIN)
  --pi-arg <arg>        Extra argument passed to every Pi process (repeatable)
  --idle-minutes <n>    Stop sessions that are idle with no browser attached
                        for this long (default 0 = keep running)
  --qr                  Print a QR code for the access URL
  -h, --help            Show this help
`;

function parseArgs(argv) {
  const options = { piArgs: [], allowedHosts: [] };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };
    switch (arg) {
      case "--port": options.port = Number(next()); break;
      case "--host": options.host = next(); break;
      case "--token": options.token = next(); break;
      case "--allowed-host": options.allowedHosts.push(next()); break;
      case "--pi-bin": options.piBin = next(); break;
      case "--pi-arg": options.piArgs.push(next()); break;
      case "--idle-minutes": options.idleMinutes = Number(next()); break;
      case "--qr": options.qr = true; break;
      case "-h": case "--help": options.help = true; break;
      default:
        if (arg.startsWith("-")) throw new Error(`Unknown option: ${arg}`);
        positional.push(arg);
    }
  }
  return { options, positional };
}

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === "IPv4" && !item.internal) return item.address;
    }
  }
  return null;
}

async function serve(options) {
  const host = options.host || process.env.TAU_HUB_HOST || "127.0.0.1";
  const port = Number.isFinite(options.port) ? options.port : Number(process.env.TAU_HUB_PORT || 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid --port");
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  let token = options.token ?? process.env.TAU_HUB_TOKEN ?? "";
  let generated = false;
  if (!loopback && !token) {
    // Never expose Pi on the network without a login.
    token = crypto.randomBytes(18).toString("base64url");
    generated = true;
  }

  const hub = createHub({
    port, host, token,
    piBin: options.piBin,
    piArgs: options.piArgs,
    idleMinutes: options.idleMinutes,
    allowedHosts: options.allowedHosts,
  });
  const address = await hub.start();
  const shownHost = loopback ? "localhost" : (host === "0.0.0.0" || host === "::" ? lanAddress() || host : host);
  const base = `http://${shownHost}:${address.port}/`;
  const link = token ? `${base}?token=${encodeURIComponent(token)}` : base;
  console.log(`Tau hub ${hub.version} listening on ${host}:${address.port}`);
  console.log(`  Open:  ${link}`);
  if (generated) console.log("  A random access token was generated because the hub is reachable from the network.");
  if (!loopback) console.log("  Anyone with this link can run commands as you. Keep it on a trusted network.");
  if (options.qr) {
    try {
      const { default: QRCode } = await import("qrcode");
      console.log(await QRCode.toString(link, { type: "terminal", small: true }));
    } catch {
      console.log("  (QR code unavailable: the qrcode package is not installed)");
    }
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    console.log("\nStopping sessions…");
    await hub.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

try {
  const { options, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (options.help || !command) {
    console.log(HELP);
    process.exit(options.help ? 0 : command ? 0 : 1);
  }
  if (command === "serve") await serve(options);
  else throw new Error(`Unknown command: ${command}`);
} catch (error) {
  console.error(`tau: ${error.message}`);
  process.exit(1);
}
