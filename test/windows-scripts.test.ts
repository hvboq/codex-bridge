import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();

test(
  'portable start.ps1 handles codex login status stderr without crashing under PowerShell 5.1',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const stage = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-ps-test-'));
    context.after(() => rm(stage, { recursive: true, force: true }));

    const toolsDir = path.join(stage, 'tools');
    const runtimeDir = path.join(stage, 'runtime');
    const codexBinDir = path.join(stage, 'app', 'node_modules', '@openai', 'codex', 'bin');
    const distSrcDir = path.join(stage, 'app', 'dist', 'src');
    await mkdir(toolsDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
    await mkdir(codexBinDir, { recursive: true });
    await mkdir(distSrcDir, { recursive: true });

    const stagedStartPs1 = path.join(toolsDir, 'start.ps1');
    await copyFile(
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'start.ps1'),
      stagedStartPs1,
    );
    await copyFile(process.execPath, path.join(runtimeDir, 'node.exe'));
    await writeFile(
      path.join(stage, 'app', 'package.json'),
      JSON.stringify({ name: 'codex-bridge-test-stage', private: true, type: 'module' }),
      'utf8',
    );
    await writeFile(
      path.join(codexBinDir, 'codex.js'),
      [
        "import { appendFileSync } from 'node:fs';",
        'const args = process.argv.slice(2);',
        "appendFileSync(process.env.TEST_LOG_FILE, args.join(' ') + '\\n', 'utf8');",
        "if (args[0] === 'login' && args[1] === 'status') {",
        "  if (process.env.TEST_MODE === 'logged_out') {",
        "    console.error('Not logged in');",
        '    process.exit(1);',
        '  }',
        "  console.error('WARNING: failed to clean up stale arg0 temp dirs');",
        "  console.error('Logged in using ChatGPT');",
        '  process.exit(0);',
        '}',
        "if (args[0] === 'login') {",
        "  console.error('Login completed');",
        '  process.exit(0);',
        '}',
        'process.exit(0);',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      path.join(distSrcDir, 'main.js'),
      [
        "import { appendFileSync } from 'node:fs';",
        "appendFileSync(process.env.TEST_LOG_FILE, 'MAIN_STARTED\\n', 'utf8');",
      ].join('\n'),
      'utf8',
    );

    const logFile = path.join(stage, 'invocations.log');
    const baseEnv = { ...process.env };
    delete baseEnv.CODEX_BRIDGE_HOME;
    delete baseEnv.CODEX_TRANSLATOR_HOME;
    baseEnv.CODEX_BRIDGE_HOST = '127.0.0.1';
    baseEnv.CODEX_BRIDGE_PORT = '8765';
    baseEnv.TEST_LOG_FILE = logFile;

    await writeFile(logFile, '', 'utf8');
    const loggedOutResult = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stagedStartPs1],
      {
        env: { ...baseEnv, TEST_MODE: 'logged_out' },
        encoding: 'utf8',
      },
    );
    assert.equal(
      loggedOutResult.status,
      0,
      `logged_out failed: ${loggedOutResult.stdout}\n${loggedOutResult.stderr}`,
    );
    const loggedOutLines = (await readFile(logFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(loggedOutLines, ['login status', 'login', 'MAIN_STARTED']);

    await writeFile(logFile, '', 'utf8');
    const loggedInResult = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', stagedStartPs1],
      {
        env: { ...baseEnv, TEST_MODE: 'logged_in_stderr' },
        encoding: 'utf8',
      },
    );
    assert.equal(
      loggedInResult.status,
      0,
      `logged_in_stderr failed: ${loggedInResult.stdout}\n${loggedInResult.stderr}`,
    );
    const loggedInLines = (await readFile(logFile, 'utf8'))
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    assert.deepEqual(loggedInLines, ['login status', 'MAIN_STARTED']);
  },
);

test(
  'build-release.ps1 guards git rev-parse stderr and multiline codex version checks',
  { skip: process.platform !== 'win32' },
  async (context) => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'codex-bridge-release-ps-test-'));
    context.after(() => rm(tempDir, { recursive: true, force: true }));

    const scriptFiles = [
      path.join(REPO_ROOT, 'scripts', 'build-release.ps1'),
      path.join(REPO_ROOT, 'scripts', 'start.ps1'),
      path.join(REPO_ROOT, 'scripts', 'test-request.ps1'),
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'start.ps1'),
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'login.ps1'),
      path.join(REPO_ROOT, 'packaging', 'windows', 'tools', 'copy-local-token.ps1'),
    ];
    for (const file of scriptFiles) {
      const bytes = await readFile(file);
      const hasNonAscii = bytes.some((byte) => byte > 0x7f);
      if (hasNonAscii) {
        const hasUtf8Bom =
          bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
        assert.ok(
          hasUtf8Bom,
          `${file} contains non-ASCII characters and must include a UTF-8 BOM for PowerShell 5.1`,
        );
      }
    }
    const astCheck = [
      '$ErrorActionPreference = "Stop"',
      ...scriptFiles.map((file) => {
        const escaped = file.replace(/'/g, "''");
        return [
          `$tokens = $null; $errors = $null`,
          `[void][System.Management.Automation.Language.Parser]::ParseFile('${escaped}', [ref]$tokens, [ref]$errors)`,
          `if ($errors.Count -gt 0) { throw "Parse error in ${escaped}: $($errors[0].Message)" }`,
        ].join('\n');
      }),
    ].join('\n');
    const astRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', astCheck],
      { encoding: 'utf8' },
    );
    assert.equal(astRun.status, 0, astRun.stderr || astRun.stdout);

    const buildReleaseSource = await readFile(
      path.join(REPO_ROOT, 'scripts', 'build-release.ps1'),
      'utf8',
    );
    const lines = buildReleaseSource.split(/\r?\n/);
    const commitStart =
      lines.findIndex((line) => line.includes('OpenAI-Codex-Apache-2.0.txt')) + 1;
    const commitEnd = lines.findIndex((line) => line.includes('$manifest = [ordered]@{'));
    assert.ok(commitStart > 0 && commitEnd > commitStart, 'failed to locate commit block');
    const commitBlock = lines.slice(commitStart, commitEnd).join('\n');

    const versionStart =
      lines.findIndex((line) => line.includes('$bundledCodex =')) + 1;
    const versionEnd = lines.findIndex((line) => line.includes('Push-Location -LiteralPath $packageRoot'));
    assert.ok(versionStart > 0 && versionEnd > versionStart, 'failed to locate version check block');
    const versionBlock = lines.slice(versionStart, versionEnd).join('\n');

    const fakeCodex = path.join(tempDir, 'fake-codex.mjs');
    await writeFile(
      fakeCodex,
      [
        "console.log('WARNING: failed to clean up stale arg0 temp dirs');",
        "console.log('codex-cli 0.177.4');",
      ].join('\n'),
      'utf8',
    );

    const commitScript = path.join(tempDir, 'check-commit.ps1');
    await writeFile(
      commitScript,
      [
        '$ErrorActionPreference = "Stop"',
        `Set-Location -LiteralPath '${tempDir.replace(/'/g, "''")}'`,
        commitBlock,
        'if ($commit -ne "") { throw "Expected empty commit outside git repo, got: $commit" }',
      ].join('\n'),
      'utf8',
    );
    const commitRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', commitScript],
      { encoding: 'utf8' },
    );
    assert.equal(
      commitRun.status,
      0,
      `commit snippet failed outside git repo:\n${commitRun.stdout}\n${commitRun.stderr}`,
    );

    const versionScript = path.join(tempDir, 'check-version.ps1');
    await writeFile(
      versionScript,
      [
        '$ErrorActionPreference = "Stop"',
        `$bundledNode = '${process.execPath.replace(/'/g, "''")}'`,
        `$bundledCodex = '${fakeCodex.replace(/'/g, "''")}'`,
        '$packageJson = [pscustomobject]@{ dependencies = [pscustomobject]@{ "@openai/codex" = "0.177.4" } }',
        versionBlock,
      ].join('\n'),
      'utf8',
    );
    const versionRun = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', versionScript],
      { encoding: 'utf8' },
    );
    assert.equal(
      versionRun.status,
      0,
      `version snippet failed on multiline output:\n${versionRun.stdout}\n${versionRun.stderr}`,
    );
  },
);
