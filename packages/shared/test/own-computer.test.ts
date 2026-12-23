import { describe, expect, test } from 'vitest';
import {
  formatOwnBrowserSetup,
  isOwnComputerTool,
  OWN_BROWSER_TOOL,
  ownBrowserSetupOf,
  ownComputerCallSummary,
  ownComputerHardlineRefusal,
  ownComputerTools,
} from '../src/index.js';
import { OWN_COMPUTER_TOOLS } from '../src/protocol/own-computer.js';

describe("the owner's Mac hardline list", () => {
  test.each([
    'rm -rf ~',
    'rm -rf ~/',
    'rm -rf ~/*',
    'rm -rf $HOME',
    'rm -rf "$HOME"',
    `rm -fr \${HOME}/`,
    'rm -rf /',
    'rm -rf /*',
    'sudo rm -rf --no-preserve-root /',
    '/bin/rm -r -f /Users/alice',
    'rm -rf /Users',
    'rm -rf /System',
    'rm -rf /Applications/',
    'cd /tmp && rm -rf ~',
    'echo hi; rm -rf /',
    'mkfs.ext4 /dev/sdb1',
    'newfs_apfs /dev/disk3',
    'diskutil eraseDisk APFS Empty disk2',
    'diskutil eraseVolume APFS X disk2s1',
    'diskutil secureErase 0 disk2',
    'diskutil partitionDisk disk2 GPT JHFS+ A 100%',
    'dd if=/dev/zero of=/dev/disk2 bs=1m',
    'sudo dd if=image.iso of=/dev/rdisk4',
    'cat image > /dev/rdisk4',
    ':(){ :|:& };:',
    'bomb(){ bomb|bomb& };bomb',
    'shutdown -h now',
    'sudo shutdown -r +1',
    'sudo -n shutdown -h now',
    'sudo -E rm -rf /Users/someone',
    'reboot',
    'sudo halt',
    'launchctl reboot',
    'csrutil disable',
    'csrutil clear',
    'adb shell input tap 100 200',
    'adb -s 192.168.1.20:42155 shell input tap 100 200',
    'adb shell screencap -p /sdcard/s.png',
    'adb exec-out screencap -p',
    'adb pull /sdcard/dcim',
    'adb shell pm list packages',
    'adb pair 192.168.1.20:37001 123456',
    'adb connect 192.168.1.20:42155',
    'adb logcat',
    'adb backup -all',
    'sudo adb shell input tap 1 2',
    'xcrun devicectl device process launch --device 00008110 com.app',
    'xcrun devicectl device copy from --device 00008110 /sdcard/x /tmp/x',
    "xcodebuild test -scheme WDA -destination 'platform=iOS,id=00008110-001234A0'",
    'iproxy 8100 8100',
    'tidevice screenshot',
    'ideviceinstaller -l',
    'idevicediagnostics ioreg',
    'afcclient -l',
    'pymobiledevice3 apps list',
    'ADB shell input tap 1 2',
    'Adb Pull /sdcard/dcim',
    'RM -RF /',
    'SHUTDOWN -h now',
    'XCODEBUILD test -destination platform=iOS,id=x',
    'a${E}db shell input tap 1 2',
    'a`e`db shell input tap 1 2',
    'a$(x)db shell input tap 1 2',
    'adb $(x)shell input tap 1 2',
    'xcrun --sdk iphoneos devicectl device install app',
    'xcrun simctl io booted screenshot /tmp/s.png',
    'simctl io booted screenshot /tmp/s.png',
    'devicectl device install app --device 00008110',
    'ios-deploy -d',
    'idb ui describe-all',
    'gidevice screenshot /tmp/s.png',
    "xcodebuild test -destination 'platform=iOS,name=iPhone 15 Pro'",
    'osascript -e \'do shell script "adb shell id"\'',
    'osascript -l JavaScript -e \'a.doShellScript("adb shell id")\'',
    'osascript -l JavaScript -e \'$.system("adb shell id")\'',
    'osascript -l JavaScript -e \'$. system("adb shell id")\'',
    "osascript -l JavaScript -e \"$['system']('adb shell id')\"",
    'osascript -l JavaScript -e \'$.system.call($, "adb shell id")\'',
    'osascript -e \'tell application "Terminal" to do script "adb shell id"\'',
    "osascript -e 'set c to \"adb shell id\"' -e 'do shell script c'",
    'python3 -m pymobiledevice3 udid',
    'python3 -mpymobiledevice3 udid',
    'pythonw -m pymobiledevice3 udid',
    "python3 -c 'import pymobiledevice3'",
    'pipx run pymobiledevice3 udid',
    'uv run --with pymobiledevice3 python -V',
    'X=adb; $X shell input tap 1 1',
    "X='rm -rf /'; $X",
    'alias p=adb',
    'xcrun SIMCTL erase all',
    'python3 -m PYMOBILEDEVICE3 udid',
    "PAGER='adb shell id' git -p log",
    "GIT_EDITOR='adb shell getprop x' git commit",
    "PS4='$(adb shell id)' bash -xc ':'",
    "trap 'adb shell id' EXIT",
    "test 'a[$(adb shell id)]' -eq 0",
    'hash -p /usr/bin/adb a',
    'hash -r -p /usr/bin/adb a',
    'hash -rp /usr/bin/adb a',
    'hash -p/usr/bin/adb a',
    'hash -p /usr/bin/xcrun a',
    'hash -p /usr/bin/osascript a',
    "PAGER+='adb shell id' git -p log",
    "EDITOR+='adb shell id' git commit",
    "GIT_CONFIG_PARAMETERS='alias.x=!adb shell id' git x",
    "GIT_CONFIG_PARAMETERS='a.b=1 alias.x=!adb shell id' git x",
    "GIT_CONFIG_VALUE_0='!adb shell id' git x",
    "GIT_EXTERNAL_DIFF='adb shell id' git diff",
    "LESSOPEN='|adb shell id' less x",
    'osascript -e \'tell app "Terminal" to doScript("adb shell id")\'',
    'osascript -e \'do shell script ("ad" & "b shell id")\'',
    'osascript -e \'do shell script (system attribute "C")\'',
    "export 'A=$(adb shell id)'",
  ])('refuses %j', (command) => {
    expect(ownComputerHardlineRefusal(command)).toMatch(/^This command was not run because /);
  });

  test.each([
    'rm -rf ~/Code/cairn/node_modules',
    'rm -rf ./build',
    'rm -rf /tmp/scratch',
    'rm -rf /Users/alice/Library/Caches/foo',
    'rm ~/notes.txt.bak',
    'ls /',
    'echo rm -rf ~ is dangerous',
    'grep -r shutdown src/',
    'git log --grep reboot',
    'diskutil list',
    'diskutil info disk2',
    'dd if=/dev/zero of=/tmp/blank bs=1m count=1',
    'dd if=/dev/urandom of=/dev/null count=1',
    'csrutil status',
    "python3 - <<'EOF'\nprint(1)\nEOF",
    'echo "$(date)" `whoami` && (cd /tmp && ls)',
    'xcodebuild -scheme Cairn build',
    "xcodebuild test -destination 'platform=iOS Simulator,name=iPhone 15 Pro'",
    'open -g -a "System Settings"',
    'open -ga "Google Chrome" https://example.com',
    'echo open the door',
    'adb devices',
    'adb devices -l',
    'adb version',
    'adb mdns services',
    'adb start-server',
    'adb kill-server',
    'adb --help',
    'echo adb shell input tap 1 2',
    'xcrun devicectl list devices',
    'python3 -m http.server',
    'osascript -e "display notification \\"hi\\""',
    'osascript -e "display notification \\"adb is nice\\""',
    'echo $HOME/Documents',
    'X=$HOME/bin; $X/tool --version',
  ])('runs %j', (command) => {
    expect(ownComputerHardlineRefusal(command)).toBeNull();
  });
});

describe('call summaries for the activity log', () => {
  test('a shell call shows its command, an act call its app and action kinds', () => {
    expect(ownComputerCallSummary('user_computer_shell', { command: 'xcodebuild' })).toBe(
      'xcodebuild',
    );
    expect(ownComputerCallSummary('user_computer_observe', { app: ' Finder ' })).toBe('Finder');
    expect(
      ownComputerCallSummary('user_computer_act', {
        app: 'Notes',
        actions: [{ kind: 'click', element: 2 }, { kind: 'type', text: 'secret' }, null],
      }),
    ).toBe('Notes: click, type');
  });
});

describe("the user's own Chrome goes through Browser MCP", () => {
  test.each(['user_computer_observe', 'user_computer_act', 'user_computer_shell'])(
    '%s sends web pages to the agent browser or user_computer_browser, never to app Google Chrome',
    (name) => {
      const description = OWN_COMPUTER_TOOLS.find((tool) => tool.name === name)?.description ?? '';
      expect(description).not.toContain('use app Google Chrome');
      expect(description).toContain('user_computer_browser');
    },
  );

  test.each(['user_computer_observe', 'user_computer_act'])(
    '%s never takes the keyboard without consent',
    (name) => {
      const description = OWN_COMPUTER_TOOLS.find((tool) => tool.name === name)?.description ?? '';
      expect(description).toContain('allowForeground true');
    },
  );

  test('user_computer_browser is offered only when the runner reports it', () => {
    expect(ownComputerTools().map((tool) => tool.name)).not.toContain(OWN_BROWSER_TOOL);
    const def = ownComputerTools({ browser: true }).find((tool) => tool.name === OWN_BROWSER_TOOL);
    expect(def?.description).toContain('signed-in sessions');
    expect(def?.description).toContain('background tabs');
    expect(def?.description).toContain(
      'Never script Chrome through user_computer_shell, osascript',
    );
    expect(isOwnComputerTool(OWN_BROWSER_TOOL)).toBe(true);
  });

  test('a setup state round-trips through the call result text', () => {
    for (const setup of [
      { state: 'not-connected' as const },
      { state: 'pairing' as const, code: '482 913' },
      { state: 'pairing' as const, code: null },
      { state: 'paused' as const },
    ])
      expect(
        ownBrowserSetupOf(
          `computer error: ${formatOwnBrowserSetup(setup)} (the action did not run)`,
        ),
      ).toEqual(setup);
    expect(ownBrowserSetupOf('✓ goto https://example.com')).toBeNull();
  });

  test('the call summary is the first command line', () => {
    expect(
      ownComputerCallSummary(OWN_BROWSER_TOOL, {
        commands: 'goto https://example.com\nsnapshot -i',
      }),
    ).toBe('goto https://example.com');
  });
});
