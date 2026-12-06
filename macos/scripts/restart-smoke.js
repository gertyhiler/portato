import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { repo, cli, fixture, command, cleanupOnExit, until } from './smoke-support.js';

const isolated = fixture('restart');
const { root, env } = isolated;
const config = join(root, 'config/portato/custom config.yaml');
writeFileSync(config, 'tubers: []\n');
const bundle = join(root, 'RestartCheck.app/Contents');
mkdirSync(join(bundle, 'MacOS'), { recursive: true });
mkdirSync(join(bundle, 'Resources'), { recursive: true });
copyFileSync(cli, join(bundle, 'Resources/portato'));
writeFileSync(join(bundle, 'Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>PortatoMenuBar</string><key>CFBundleIdentifier</key><string>dev.portato.restart-check</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>');
const cleanup = cleanupOnExit(async () => {
  await command([cli, '--config', config, 'stop'], env);
  isolated.remove();
});
try {
  const products = (await command(['swift', 'build', '--package-path', 'macos', '--show-bin-path'], env, 120000)).trim();
  const source = readFileSync(join(repo, 'macos/Sources/PortatoMenuBar/main.swift'), 'utf8')
    .split('if CommandLine.arguments.contains("--list-json") {')[0];
  const harness = String.raw`
extension AppDelegate {
    func checkRestart() {
        var previousPID: Int32?
        var completed = false
        let deadline = Date().addingTimeInterval(25)
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { timer in
            if Date() > deadline {
                fputs("Restart check timed out\n", stderr)
                exit(1)
            }
            guard let client = self.client, !self.restarting, !self.starting,
                  let pid = try? client.location.processID() else { return }
            if let previousPID {
                if ProcessInfo.processInfo.environment["RESTART_CHECK_EXTERNAL"] == "YES",
                   let failure = self.startupProblem {
                    precondition(previousPID == pid)
                    precondition(failure.contains("another running session"))
                    print("PASS: menu refuses to stop another foreground session")
                    NSApplication.shared.terminate(nil)
                    return
                }
                guard previousPID != pid else { return }
                precondition(self.daemonInfo?.configPath == ProcessInfo.processInfo.environment["RESTART_CHECK_CONFIG"])
                precondition(client.location.socket == ProcessInfo.processInfo.environment["PORTATO_SOCKET"])
                precondition(self.startupProblem == nil)
                completed = true
            } else {
                previousPID = pid
                let entry = self.item.menu!.items.first { $0.title == "Restart Daemon" }!
                precondition(entry.isEnabled)
                precondition(NSApp.sendAction(entry.action!, to: entry.target, from: entry))
                precondition(self.restarting)
                precondition(!self.item.menu!.items.first { $0.title.hasPrefix("Restarting Daemon") }!.isEnabled)
            }
            if completed {
                timer.invalidate()
                print("PASS: real menu action replaces daemon PID and preserves custom config/socket")
                NSApplication.shared.terminate(nil)
            }
        }
    }
}
let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
delegate.checkRestart()
withExtendedLifetime(delegate) { app.run() }
`;
  const main = join(root, 'main.swift');
  writeFileSync(main, source + harness);
  const executable = join(bundle, 'MacOS/PortatoMenuBar');
  await command(['swiftc', '-I', products, join(products, 'PortatoCore.o'), main,
    join(repo, 'macos/Sources/PortatoMenuBar/TunnelEditor.swift'), '-o', executable], env, 120000);
  const external = Bun.spawn([cli, '--config', config, 'daemon'], { env, stdout: 'ignore', stderr: 'ignore' });
  try {
    await until(async () => {
      try { await command([cli, 'list'], env); return true; } catch { return false; }
    }, 'external daemon startup');
    console.log((await command([executable, '-startDaemon', 'NO'], {
      ...env, RESTART_CHECK_CONFIG: config, RESTART_CHECK_EXTERNAL: 'YES',
    }, 35000)).trim());
    assert.equal(external.exitCode, null, 'External daemon was stopped');
  } finally {
    if (external.exitCode === null) { external.kill('SIGTERM'); await external.exited; }
  }
  await command(['/bin/sh', '-c', '"$1" --config "$2" daemon >/dev/null 2>&1 &', 'restart-fixture', cli, config], env);
  let draining;
  try {
    await until(async () => {
      try { await command([cli, 'list'], env); return true; } catch { return false; }
    }, 'isolated daemon startup');
    draining = createConnection(env.PORTATO_SOCKET);
    await new Promise((resolve, reject) => { draining.once('connect', resolve); draining.once('error', reject); });
    draining.write('GET /healthz HTTP/1.1\r\n');
    console.log((await command([executable, '-startDaemon', 'NO'], { ...env, RESTART_CHECK_CONFIG: config }, 35000)).trim());
    await command([cli, 'list'], env);
    console.log('PASS: replacement daemon survives menu exit');
  } finally {
    draining?.destroy();
  }
} finally {
  await cleanup();
}
