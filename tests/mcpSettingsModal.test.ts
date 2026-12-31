import { act, createElement } from 'react';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MCP_PERMISSIONS,
  DEFAULT_MCP_PORT,
  MCP_PERMISSION_TIERS,
  MAX_MCP_PORT,
  MCP_CLIENT_TOKEN_PLACEHOLDER,
  MIN_MCP_PORT,
  McpSettingsModal,
  McpSingleFlightGate,
  addAllowedDirectory,
  allowedDirectoryDedupKey,
  attemptMcpDialogClose,
  buildMcpClientConfig,
  buildMcpListenUrl,
  buildNetworkInterfaceOptions,
  canCloseMcpDialog,
  cloneMcpConfig,
  createDraftRaceController,
  createStatusPushSequencer,
  createTokenOpRaceController,
  formatAllowedDirectoryDisplay,
  groupMcpToolsByTier,
  isMcpConfigEqual,
  normalizeAllowedDirectories,
  pickAllowedDirectory,
  removeAllowedDirectory,
  shouldShowEffectivePlaintextWarning,
  shouldShowLegacyReadOnlyHint,
  shouldShowPlaintextLanWarning,
  validateMcpPort,
} from '@/components/McpSettingsModal';
import type {
  McpConfig,
  McpPermissions,
  McpStatusDto,
  McpToolCatalogItem,
  NetworkInterfaceDto,
} from '@/lib/tauri';

const coreMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  isTauri: vi.fn(() => false),
}));

const eventMocks = vi.hoisted(() => ({
  listen: vi.fn(),
}));

const dialogMocks = vi.hoisted(() => ({
  open: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: coreMocks.invoke,
  isTauri: coreMocks.isTauri,
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: eventMocks.listen,
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: dialogMocks.open,
}));

function makePermissions(overrides: Partial<McpPermissions> = {}): McpPermissions {
  return {
    readInfo: true,
    localProcess: true,
    aiTools: false,
    fileAccess: false,
    ...overrides,
  };
}

function makeConfig(overrides: Partial<McpConfig> = {}): McpConfig {
  return {
    enabled: true,
    bindMode: { kind: 'local_only' },
    port: 8901,
    permissions: makePermissions(),
    allowedDirectories: [],
    ...overrides,
  };
}

function makeStatus(overrides: Partial<McpStatusDto> = {}): McpStatusDto {
  return {
    state: 'running',
    desiredConfig: makeConfig(),
    effectiveConfig: makeConfig(),
    effectiveListenAddr: '127.0.0.1:8901',
    accessMode: 'read_write',
    permissions: makePermissions(),
    allowedDirectories: [],
    lastError: null,
    tokenConfigured: true,
    toolCount: 1,
    tools: [{ name: 'ping', description: '健康检查', access: 'read_only', tier: 'read_info' }],
    ...overrides,
  };
}

function makeInterfaces(): NetworkInterfaceDto[] {
  return [
    { name: 'lo', ip: '127.0.0.1', kind: 'loopback', recommended: false },
    { name: 'lo6', ip: '::1', kind: 'loopback', recommended: false },
    { name: 'tailscale0', ip: '100.64.0.2', kind: 'tailscale', recommended: true },
    { name: 'eth0', ip: '192.168.1.20', kind: 'lan', recommended: false },
    { name: 'docker0', ip: '172.17.0.1', kind: 'other', recommended: false },
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
  dialogMocks.open.mockReset();
  coreMocks.isTauri.mockReturnValue(false);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('validateMcpPort', () => {
  it('exposes the v2 port constants', () => {
    expect(DEFAULT_MCP_PORT).toBe(8901);
    expect(MIN_MCP_PORT).toBe(1024);
    expect(MAX_MCP_PORT).toBe(65535);
    expect(MCP_CLIENT_TOKEN_PLACEHOLDER).toBe('<YOUR_MCP_TOKEN>');
  });

  it('accepts valid integers including the configured boundaries', () => {
    expect(validateMcpPort('8901')).toEqual({ valid: true, port: 8901 });
    expect(validateMcpPort(' 9000 ')).toEqual({ valid: true, port: 9000 });
    expect(validateMcpPort('1024')).toEqual({ valid: true, port: 1024 });
    expect(validateMcpPort('65535')).toEqual({ valid: true, port: 65535 });
  });

  it('rejects empty, non-numeric, out-of-range and fractional inputs', () => {
    for (const input of ['', '   ']) {
      const result = validateMcpPort(input);
      expect(result.valid).toBe(false);
    }
    for (const input of ['abc', '8901.5', '-1', '1e4', '0x2265']) {
      expect(validateMcpPort(input).valid).toBe(false);
    }
    for (const input of ['0', '80', '1023', '65536', '999999']) {
      expect(validateMcpPort(input).valid).toBe(false);
    }
  });
});

describe('buildMcpListenUrl', () => {
  it('builds URLs for IPv4 and localhost listen addresses', () => {
    expect(buildMcpListenUrl('127.0.0.1:8901')).toBe('http://127.0.0.1:8901/mcp');
    expect(buildMcpListenUrl('127.0.0.1:8901')).toBe('http://127.0.0.1:8901/mcp');
    expect(buildMcpListenUrl('localhost:9000')).toBe('http://localhost:9000/mcp');
  });

  it('builds URLs for bracketed IPv6 and bare IPv6 addresses', () => {
    expect(buildMcpListenUrl('[::1]:8901')).toBe('http://[::1]:8901/mcp');
    expect(buildMcpListenUrl('::1')).toBe('http://[::1]/mcp');
    expect(buildMcpListenUrl('[fe80::1]:8901')).toBe('http://[fe80::1]:8901/mcp');
  });

  it('trims outer whitespace and normalizes leading scheme or trailing slash', () => {
    expect(buildMcpListenUrl('  192.168.1.20:8901  ')).toBe('http://192.168.1.20:8901/mcp');
    expect(buildMcpListenUrl('http://127.0.0.1:8901/')).toBe('http://127.0.0.1:8901/mcp');
  });

  it('returns null for empty, missing, malformed or unsafe addresses', () => {
    expect(buildMcpListenUrl(null)).toBeNull();
    expect(buildMcpListenUrl('')).toBeNull();
    expect(buildMcpListenUrl('   ')).toBeNull();
    expect(buildMcpListenUrl('127.0.0.1')).toBeNull();
    expect(buildMcpListenUrl('localhost')).toBeNull();
    expect(buildMcpListenUrl('127.0.0.1:')).toBeNull();
    expect(buildMcpListenUrl('127.0.0.1:99999')).toBeNull();
    expect(buildMcpListenUrl('127.0.0.1:0')).toBeNull();
    expect(buildMcpListenUrl('[::1')).toBeNull();
    expect(buildMcpListenUrl('[not-ipv6]:8901')).toBeNull();
    expect(buildMcpListenUrl('127.0.0.1:8901 extra')).toBeNull();
    expect(buildMcpListenUrl('127.0.0.1:8901\n')).toBe('http://127.0.0.1:8901/mcp');
    expect(buildMcpListenUrl('127.0.0.1:89\u000001')).toBeNull();
    expect(buildMcpListenUrl('999.1.1.1:8901')).toBeNull();
  });
});

describe('buildNetworkInterfaceOptions', () => {
  it('starts with local-only and filters loopback interfaces', () => {
    const options = buildNetworkInterfaceOptions(makeInterfaces(), { kind: 'local_only' });
    expect(options[0]).toEqual({ value: 'local', label: '127.0.0.1（仅本机）' });
    expect(options.some((option) => option.label.includes('127.0.0.1 ·'))).toBe(false);
    expect(options.some((option) => option.label.includes('::1'))).toBe(false);
  });

  it('labels Tailscale, LAN and other interfaces with recommended wording', () => {
    const options = buildNetworkInterfaceOptions(makeInterfaces(), { kind: 'local_only' });
    expect(options).toEqual([
      { value: 'local', label: '127.0.0.1（仅本机）' },
      { value: 'ip:100.64.0.2', label: '100.64.0.2 · tailscale0（Tailscale 推荐）' },
      { value: 'ip:192.168.1.20', label: '192.168.1.20 · eth0（局域网 IP）' },
      { value: 'ip:172.17.0.1', label: '172.17.0.1 · docker0（其他网卡）' },
    ]);
  });

  it('deduplicates repeated IPs and preserves unknown current interface_ip', () => {
    const interfaces: NetworkInterfaceDto[] = [
      ...makeInterfaces(),
      { name: 'eth0-alias', ip: '192.168.1.20', kind: 'lan', recommended: false },
    ];
    const known = buildNetworkInterfaceOptions(interfaces, {
      kind: 'interface_ip',
      ip: '192.168.1.20',
    });
    expect(known.filter((option) => option.value === 'ip:192.168.1.20')).toHaveLength(1);

    const unknown = buildNetworkInterfaceOptions(interfaces, {
      kind: 'interface_ip',
      ip: '10.0.0.9',
    });
    expect(unknown[unknown.length - 1]).toEqual({
      value: 'ip:10.0.0.9',
      label: '10.0.0.9（当前配置）',
    });
  });
});

describe('shouldShowPlaintextLanWarning', () => {
  it('does not warn for local-only or Tailscale bindings', () => {
    expect(shouldShowPlaintextLanWarning({ kind: 'local_only' }, makeInterfaces())).toBe(false);
    expect(
      shouldShowPlaintextLanWarning(
        { kind: 'interface_ip', ip: '100.64.0.2' },
        makeInterfaces(),
      ),
    ).toBe(false);
  });

  it('warns for LAN and unknown non-loopback interface IPs', () => {
    expect(
      shouldShowPlaintextLanWarning(
        { kind: 'interface_ip', ip: '192.168.1.20' },
        makeInterfaces(),
      ),
    ).toBe(true);
    expect(
      shouldShowPlaintextLanWarning(
        { kind: 'interface_ip', ip: '10.0.0.9' },
        makeInterfaces(),
      ),
    ).toBe(true);
    expect(
      shouldShowPlaintextLanWarning(
        { kind: 'interface_ip', ip: '172.17.0.1' },
        makeInterfaces(),
      ),
    ).toBe(true);
  });

  it('treats loopback interface IPs as safe', () => {
    expect(
      shouldShowPlaintextLanWarning(
        { kind: 'interface_ip', ip: '127.0.0.1' },
        makeInterfaces(),
      ),
    ).toBe(false);
    expect(
      shouldShowPlaintextLanWarning({ kind: 'interface_ip', ip: '::1' }, makeInterfaces()),
    ).toBe(false);
  });

  it('detects plaintext warnings from effective listen address independently of draft', () => {
    expect(shouldShowEffectivePlaintextWarning(null, makeInterfaces())).toBe(false);
    expect(shouldShowEffectivePlaintextWarning('127.0.0.1:8901', makeInterfaces())).toBe(false);
    expect(shouldShowEffectivePlaintextWarning('localhost:8901', makeInterfaces())).toBe(false);
    expect(shouldShowEffectivePlaintextWarning('[::1]:8901', makeInterfaces())).toBe(false);
    expect(shouldShowEffectivePlaintextWarning('100.64.0.2:8901', makeInterfaces())).toBe(false);
    expect(shouldShowEffectivePlaintextWarning('192.168.1.20:8901', makeInterfaces())).toBe(true);
    expect(shouldShowEffectivePlaintextWarning('10.0.0.9:8901', makeInterfaces())).toBe(true);
    expect(shouldShowEffectivePlaintextWarning('100.128.0.1:8901', makeInterfaces())).toBe(true);
    expect(shouldShowEffectivePlaintextWarning('not-an-address', makeInterfaces())).toBe(false);
  });
});

describe('buildMcpClientConfig', () => {
  it('emits subtitle-master HTTP config with placeholder token when no token is supplied', () => {
    const json = buildMcpClientConfig('http://127.0.0.1:8901/mcp');
    const parsed = JSON.parse(json) as {
      mcpServers: Record<
        string,
        { type: string; url: string; headers: { Authorization: string } }
      >;
    };
    expect(parsed.mcpServers['subtitle-master']).toEqual({
      type: 'http',
      url: 'http://127.0.0.1:8901/mcp',
      headers: { Authorization: `Bearer ${MCP_CLIENT_TOKEN_PLACEHOLDER}` },
    });
    expect(json).toContain('\n  ');
  });

  it('uses placeholder for null/empty/whitespace tokens and real token otherwise', () => {
    for (const token of [null, undefined, '', '   ']) {
      const json = buildMcpClientConfig('http://127.0.0.1:8901/mcp', token);
      expect(json).toContain(`Bearer ${MCP_CLIENT_TOKEN_PLACEHOLDER}`);
    }
    const real = buildMcpClientConfig('http://100.64.0.2:8901/mcp', 'token-abc');
    const parsed = JSON.parse(real) as {
      mcpServers: Record<string, { headers: { Authorization: string } }>;
    };
    expect(parsed.mcpServers['subtitle-master'].headers.Authorization).toBe('Bearer token-abc');
  });
});

describe('Windows verbatim path display and deduplication', () => {
  it('formats verbatim drive and UNC paths for display without touching other paths', () => {
    expect(formatAllowedDirectoryDisplay('\\\\?\\F:\\临时目录\\字幕')).toBe(
      'F:\\临时目录\\字幕',
    );
    expect(formatAllowedDirectoryDisplay('\\\\?\\f:\\sub')).toBe('F:\\sub');
    expect(formatAllowedDirectoryDisplay('\\\\?\\UNC\\srv\\share\\dir')).toBe(
      '\\\\srv\\share\\dir',
    );
    expect(formatAllowedDirectoryDisplay('\\\\?\\unc\\srv\\share\\dir')).toBe(
      '\\\\srv\\share\\dir',
    );
    expect(formatAllowedDirectoryDisplay('F:\\normal')).toBe('F:\\normal');
    expect(formatAllowedDirectoryDisplay('/Users/me/subs')).toBe('/Users/me/subs');
    expect(formatAllowedDirectoryDisplay('/home/me/subs')).toBe('/home/me/subs');
  });

  it('deduplicates verbatim and standard Windows drive paths', () => {
    expect(
      normalizeAllowedDirectories([
        '\\\\?\\F:\\临时目录\\字幕',
        'F:\\临时目录\\字幕',
        'f:/临时目录/字幕/',
      ]),
    ).toEqual(['\\\\?\\F:\\临时目录\\字幕']);
    expect(allowedDirectoryDedupKey('\\\\?\\F:\\临时目录\\字幕')).toBe(
      allowedDirectoryDedupKey('F:\\临时目录\\字幕'),
    );
    expect(allowedDirectoryDedupKey('f:/临时目录/字幕/')).toBe('f:\\临时目录\\字幕');
    expect(allowedDirectoryDedupKey('C:\\')).toBe('c:\\');
    expect(allowedDirectoryDedupKey('C:\\\\foo\\\\bar\\\\')).toBe('c:\\foo\\bar');
  });

  it('deduplicates verbatim and standard UNC paths', () => {
    expect(
      normalizeAllowedDirectories([
        '\\\\?\\UNC\\Srv\\Share\\Dir',
        '\\\\srv\\share\\dir\\',
      ]),
    ).toEqual(['\\\\?\\UNC\\Srv\\Share\\Dir']);
    expect(allowedDirectoryDedupKey('\\\\?\\UNC\\Srv\\Share\\Dir')).toBe(
      allowedDirectoryDedupKey('\\\\srv\\share\\dir\\'),
    );
    expect(allowedDirectoryDedupKey('//Srv/Share/Dir//', true)).toBe(
      '\\\\srv\\share\\dir',
    );
    expect(allowedDirectoryDedupKey('\\\\srv\\share\\')).toBe('\\\\srv\\share');
  });

  it('preserves exact case-sensitivity for Unix paths', () => {
    expect(normalizeAllowedDirectories(['/tmp/A', '/tmp/a'])).toEqual([
      '/tmp/A',
      '/tmp/a',
    ]);
    expect(allowedDirectoryDedupKey('/tmp/A')).toBe('/tmp/A');
    expect(allowedDirectoryDedupKey('/tmp/a')).toBe('/tmp/a');
    expect(allowedDirectoryDedupKey('  /tmp/A  ')).toBe('/tmp/A');
  });

  it('leaves unsafe verbatim paths untouched for display and keeps them distinct', () => {
    const forwardSlash = '\\\\?\\F:\\a/b';
    const missingShare = '\\\\?\\UNC\\srv';
    const trailingDot = '\\\\?\\F:\\sub.';
    const trailingBackslash = '\\\\?\\F:\\sub\\';
    const reserved = '\\\\?\\F:\\CON';
    const parentSegment = '\\\\?\\F:\\a\\..\\b';
    const standardWord = 'F:\\a\\b';
    const standardSub = 'F:\\sub';
    const standardTrailingDot = 'F:\\sub.';

    expect(formatAllowedDirectoryDisplay(forwardSlash)).toBe(forwardSlash);
    expect(formatAllowedDirectoryDisplay(missingShare)).toBe(missingShare);
    expect(formatAllowedDirectoryDisplay(reserved)).toBe(reserved);
    expect(formatAllowedDirectoryDisplay(parentSegment)).toBe(parentSegment);

    expect(allowedDirectoryDedupKey(forwardSlash)).not.toBe(
      allowedDirectoryDedupKey(standardWord),
    );
    expect(allowedDirectoryDedupKey(trailingDot)).not.toBe(
      allowedDirectoryDedupKey(standardTrailingDot),
    );
    expect(allowedDirectoryDedupKey(trailingBackslash)).not.toBe(
      allowedDirectoryDedupKey(standardSub),
    );
    expect(
      normalizeAllowedDirectories([forwardSlash, standardWord]),
    ).toEqual([forwardSlash, standardWord]);
  });

  it('does not trim verbatim paths before validation or preservation', () => {
    const verbatim = '\\\\?\\F:\\sub ';
    const standard = 'F:\\sub';
    expect(formatAllowedDirectoryDisplay(verbatim)).toBe(verbatim);
    expect(allowedDirectoryDedupKey(verbatim)).not.toBe(
      allowedDirectoryDedupKey(standard),
    );
    expect(normalizeAllowedDirectories([verbatim, standard])).toEqual([
      verbatim,
      standard,
    ]);
    expect(removeAllowedDirectory([verbatim, standard], standard)).toEqual([
      verbatim,
    ]);
  });

  it('only treats forward-slash UNC as Windows paths on Windows hosts', () => {
    expect(
      normalizeAllowedDirectories(['//tmp/A', '//tmp/a'], false),
    ).toEqual(['//tmp/A', '//tmp/a']);
    expect(removeAllowedDirectory(['//tmp/A', '//tmp/a'], '//tmp/A', false)).toEqual([
      '//tmp/a',
    ]);
    expect(allowedDirectoryDedupKey('//tmp/A', false)).toBe('//tmp/A');

    expect(
      normalizeAllowedDirectories(
        [
          '//Srv/Share/Dir',
          '\\\\?\\UNC\\Srv\\Share\\Dir',
          '\\\\srv\\share\\dir\\',
        ],
        true,
      ),
    ).toEqual(['//Srv/Share/Dir']);
    expect(allowedDirectoryDedupKey('//Srv/Share/Dir', true)).toBe(
      allowedDirectoryDedupKey('\\\\?\\UNC\\Srv\\Share\\Dir', true),
    );
  });

  it('treats verbatim and simplified backend paths as equal in isMcpConfigEqual', () => {
    const base = makeConfig({ allowedDirectories: ['\\\\?\\F:\\sub'] });
    expect(
      isMcpConfigEqual(base, makeConfig({ allowedDirectories: ['F:\\sub'] })),
    ).toBe(true);
    expect(
      isMcpConfigEqual(base, makeConfig({ allowedDirectories: ['f:/sub/'] })),
    ).toBe(true);
    expect(
      isMcpConfigEqual(base, makeConfig({ allowedDirectories: ['F:\\other'] })),
    ).toBe(false);
  });
});

describe('v3 permissions and whitelist config helpers', () => {
  it('normalizes whitelist directories, trims blanks and deduplicates in order', () => {
    expect(normalizeAllowedDirectories(null)).toEqual([]);
    expect(normalizeAllowedDirectories('not-an-array')).toEqual([]);
    expect(
      normalizeAllowedDirectories([' /tmp/a ', '/tmp/a', '', '   ', 42, '/tmp/b', '/tmp/b']),
    ).toEqual(['/tmp/a', '/tmp/b']);
  });

  it('adds and removes whitelisted directories immutably with deduplication', () => {
    const initial = ['/tmp/a'];
    expect(addAllowedDirectory(initial, ' /tmp/a ')).toEqual(['/tmp/a']);
    const added = addAllowedDirectory(initial, ' /tmp/b ');
    expect(added).toEqual(['/tmp/a', '/tmp/b']);
    expect(initial).toEqual(['/tmp/a']);
    expect(addAllowedDirectory(added, '')).toEqual(['/tmp/a', '/tmp/b']);

    expect(removeAllowedDirectory(added, ' /tmp/a ')).toEqual(['/tmp/b']);
    expect(removeAllowedDirectory(added, '/tmp/missing')).toEqual(['/tmp/a', '/tmp/b']);
  });

  it('clones v3 config with default permissions and normalized directories', () => {
    expect(cloneMcpConfig(null)).toEqual({
      enabled: false,
      bindMode: { kind: 'local_only' },
      port: DEFAULT_MCP_PORT,
      permissions: DEFAULT_MCP_PERMISSIONS,
      allowedDirectories: [],
    });
    const partial = {
      enabled: true,
      bindMode: { kind: 'interface_ip', ip: '100.64.0.2' },
      port: 9000,
      permissions: { readInfo: true, aiTools: true },
      allowedDirectories: [' /tmp/a ', '/tmp/a', ''],
    } as unknown as McpConfig;
    expect(cloneMcpConfig(partial)).toEqual({
      enabled: true,
      bindMode: { kind: 'interface_ip', ip: '100.64.0.2' },
      port: 9000,
      permissions: {
        readInfo: true,
        localProcess: true,
        aiTools: true,
        fileAccess: false,
      },
      allowedDirectories: ['/tmp/a'],
    });
  });

  it('detects draft changes across all 4 permission bits and allowedDirectories', () => {
    const base = makeConfig({ allowedDirectories: ['/tmp/a'] });
    expect(isMcpConfigEqual(base, cloneMcpConfig(base))).toBe(true);

    const permissionKeys: Array<keyof McpPermissions> = [
      'readInfo',
      'localProcess',
      'aiTools',
      'fileAccess',
    ];
    for (const key of permissionKeys) {
      const changed = {
        ...base,
        permissions: { ...base.permissions, [key]: !base.permissions[key] },
      };
      expect(isMcpConfigEqual(base, changed), `permission ${key} should mark dirty`).toBe(false);
    }

    expect(
      isMcpConfigEqual(base, { ...base, allowedDirectories: ['/tmp/a', '/tmp/b'] }),
    ).toBe(false);
    expect(isMcpConfigEqual(base, { ...base, allowedDirectories: [] })).toBe(false);
    expect(
      isMcpConfigEqual(
        { ...base, allowedDirectories: ['/tmp/a', '/tmp/b'] },
        { ...base, allowedDirectories: ['/tmp/b', '/tmp/a'] },
      ),
    ).toBe(false);
    expect(isMcpConfigEqual(base, { ...base, port: 9000 })).toBe(false);
    expect(isMcpConfigEqual(base, { ...base, enabled: false })).toBe(false);
    expect(
      isMcpConfigEqual(base, { ...base, bindMode: { kind: 'interface_ip', ip: '100.64.0.2' } }),
    ).toBe(false);
  });

  it('flags legacy read-only effective configs for the conservative upgrade hint', () => {
    expect(shouldShowLegacyReadOnlyHint(null)).toBe(false);
    expect(
      shouldShowLegacyReadOnlyHint(
        makeConfig({ permissions: makePermissions({ localProcess: false }) }),
      ),
    ).toBe(true);
    expect(shouldShowLegacyReadOnlyHint(makeConfig())).toBe(false);
    expect(
      shouldShowLegacyReadOnlyHint(
        makeConfig({ permissions: makePermissions({ readInfo: false, localProcess: false }) }),
      ),
    ).toBe(false);
    expect(
      shouldShowLegacyReadOnlyHint(
        makeConfig({
          permissions: makePermissions({ localProcess: false, aiTools: true }),
        }),
      ),
    ).toBe(false);
    expect(
      shouldShowLegacyReadOnlyHint(
        makeConfig({
          permissions: makePermissions({ localProcess: false, fileAccess: true }),
        }),
      ),
    ).toBe(false);
  });
});

describe('v3 tiered tool catalog grouping', () => {
  const tools: McpToolCatalogItem[] = [
    { name: 'app_info', description: '应用信息', access: 'read_only', tier: 'read_info' },
    { name: 'clean_srt', description: '清理字幕', access: 'read_write', tier: 'local_process' },
    { name: 'translate', description: '翻译字幕', access: 'read_write', tier: 'ai_tools' },
    { name: 'read_subtitle', description: '读取字幕', access: 'read_only', tier: 'file_access' },
    { name: 'probe_video', description: '探测视频', access: 'read_only', tier: 'read_info' },
  ];

  it('groups tools by 4 tiers in fixed order with counts and effective enabled state', () => {
    const groups = groupMcpToolsByTier(
      tools,
      makePermissions({
        readInfo: true,
        localProcess: false,
        aiTools: true,
        fileAccess: false,
      }),
    );
    expect(groups.map((group) => group.tier)).toEqual([
      'read_info',
      'local_process',
      'ai_tools',
      'file_access',
    ]);
    expect(groups.map((group) => group.label)).toEqual(
      MCP_PERMISSION_TIERS.map((meta) => meta.label),
    );
    expect(groups.map((group) => group.tools.length)).toEqual([2, 1, 1, 1]);
    expect(groups.map((group) => group.enabled)).toEqual([true, false, true, false]);
    expect(groups[0].tools.map((tool) => tool.name)).toEqual(['app_info', 'probe_video']);
  });

  it('handles missing tools or permissions without throwing', () => {
    const groups = groupMcpToolsByTier(null, null);
    expect(groups).toHaveLength(4);
    expect(groups.every((group) => group.tools.length === 0 && !group.enabled)).toBe(true);
  });
});

describe('race controllers', () => {
  it('keeps draft edits made during apply dirty instead of being clobbered', () => {
    const controller = createDraftRaceController();
    const submitted = controller.snapshot();

    // 模拟提交期间用户继续编辑：版本推进后旧提交回包不得视为当前草稿。
    controller.markEdited();
    expect(controller.isCurrent(submitted)).toBe(false);

    // 重新提交并成功后同步会再次推进版本并使旧版本失效。
    const resubmitted = controller.snapshot();
    expect(controller.isCurrent(resubmitted)).toBe(true);
    controller.markSynced();
    expect(controller.isCurrent(resubmitted)).toBe(false);
  });

  it('invalidates in-flight token reads when rotation bumps tokenOpVersionRef', () => {
    const controller = createTokenOpRaceController();
    const reading = controller.snapshot();
    expect(controller.isCurrent(reading)).toBe(true);

    controller.invalidate();
    expect(controller.isCurrent(reading)).toBe(false);
    expect(controller.version).toBe(reading + 1);

    const rotated = controller.snapshot();
    expect(controller.isCurrent(rotated)).toBe(true);
    controller.invalidate();
    expect(controller.isCurrent(rotated)).toBe(false);
  });

  it('ignores a late initial snapshot after a pushed status event arrives', () => {
    const sequencer = createStatusPushSequencer();
    const snapshotSeq = sequencer.captureSnapshotSeq();
    expect(sequencer.isSnapshotCurrent(snapshotSeq)).toBe(true);

    sequencer.recordPush();
    expect(sequencer.isSnapshotCurrent(snapshotSeq)).toBe(false);
    expect(sequencer.value).toBe(snapshotSeq + 1);

    const freshSnapshotSeq = sequencer.captureSnapshotSeq();
    expect(sequencer.isSnapshotCurrent(freshSnapshotSeq)).toBe(true);
    sequencer.recordPush();
    sequencer.recordPush();
    expect(sequencer.value).toBe(snapshotSeq + 3);
    expect(sequencer.isSnapshotCurrent(freshSnapshotSeq)).toBe(false);
  });

  it('allows reading status data through a simulator loop without mutating callers', () => {
    const status = makeStatus();
    const snapshot = JSON.parse(JSON.stringify(status)) as McpStatusDto;
    expect(snapshot.desiredConfig.bindMode).toEqual({ kind: 'local_only' });
    expect(snapshot.desiredConfig.permissions).toEqual(DEFAULT_MCP_PERMISSIONS);
    expect(snapshot.desiredConfig.allowedDirectories).toEqual([]);
    expect(snapshot.effectiveConfig?.permissions.aiTools).toBe(false);
    expect(snapshot.tools[0].access).toBe('read_only');
    expect(snapshot.tools[0].tier).toBe('read_info');
  });
});

describe('single-flight gate and close guard', () => {
  it('blocks Escape/overlay/close attempts while busy', () => {
    const onClose = vi.fn();
    expect(canCloseMcpDialog(true)).toBe(false);
    expect(attemptMcpDialogClose(true, onClose)).toBe(false);
    expect(onClose).not.toHaveBeenCalled();

    expect(canCloseMcpDialog(false)).toBe(true);
    expect(attemptMcpDialogClose(false, onClose)).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('rejects overlapping saves until the in-flight save finishes', async () => {
    const gate = new McpSingleFlightGate();
    expect(gate.tryStart()).toBe(true);
    expect(gate.isBusy).toBe(true);
    expect(gate.tryStart()).toBe(false);

    await Promise.resolve();
    gate.finish();
    expect(gate.isBusy).toBe(false);
    expect(gate.tryStart()).toBe(true);
    gate.finish();
  });
});

describe('tauri v3 MCP IPC contract', () => {
  it('rejects IPC calls cleanly outside a Tauri runtime', async () => {
    const tauri = await import('@/lib/tauri');
    await expect(tauri.getMcpStatus()).rejects.toThrow('MCP 服务仅在桌面端可用');
    await expect(tauri.applyMcpConfig(makeConfig())).rejects.toThrow('MCP 服务仅在桌面端可用');
    await expect(tauri.getMcpToken()).rejects.toThrow('MCP 服务仅在桌面端可用');
    await expect(tauri.rotateMcpToken()).rejects.toThrow('MCP 服务仅在桌面端可用');
    await expect(tauri.listNetworkInterfaces()).rejects.toThrow('MCP 服务仅在桌面端可用');
    expect(coreMocks.invoke).not.toHaveBeenCalled();

    const unlisten = await tauri.subscribeMcpStatus(() => {});
    expect(typeof unlisten).toBe('function');
    expect(eventMocks.listen).not.toHaveBeenCalled();
  });

  it('invokes the 5 v3 commands with exact camelCase arguments', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    const tauri = await import('@/lib/tauri');
    const permissions = makePermissions({ aiTools: true, fileAccess: true });
    const config = makeConfig({
      bindMode: { kind: 'interface_ip', ip: '100.64.0.2' },
      permissions,
      allowedDirectories: ['/tmp/allowed'],
    });

    coreMocks.invoke
      .mockResolvedValueOnce(makeStatus())
      .mockResolvedValueOnce(
        makeStatus({
          desiredConfig: config,
          effectiveConfig: config,
          permissions,
          allowedDirectories: ['/tmp/allowed'],
        }),
      )
      .mockResolvedValueOnce({ token: 'secret' })
      .mockResolvedValueOnce({ token: 'rotated' })
      .mockResolvedValueOnce([{ name: 'eth0', ip: '192.168.1.20', kind: 'lan', recommended: false }]);

    await expect(tauri.getMcpStatus()).resolves.toEqual(makeStatus());
    expect(coreMocks.invoke).toHaveBeenNthCalledWith(1, 'get_mcp_status', undefined);

    const applied = await tauri.applyMcpConfig(config);
    expect(coreMocks.invoke).toHaveBeenNthCalledWith(2, 'apply_mcp_config', { config });
    expect(applied.permissions).toEqual(permissions);
    expect(applied.allowedDirectories).toEqual(['/tmp/allowed']);
    expect(config.permissions).toEqual({
      readInfo: true,
      localProcess: true,
      aiTools: true,
      fileAccess: true,
    });

    await expect(tauri.getMcpToken()).resolves.toEqual({ token: 'secret' });
    expect(coreMocks.invoke).toHaveBeenNthCalledWith(3, 'get_mcp_token', undefined);

    await expect(tauri.rotateMcpToken()).resolves.toEqual({ token: 'rotated' });
    expect(coreMocks.invoke).toHaveBeenNthCalledWith(4, 'rotate_mcp_token', undefined);

    await tauri.listNetworkInterfaces();
    expect(coreMocks.invoke).toHaveBeenNthCalledWith(5, 'list_network_interfaces', undefined);
  });

  it('subscribes to mcp://status and forwards event payloads to the handler', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    const unlisten = vi.fn();
    let listener: ((event: { payload: McpStatusDto }) => void) | undefined;
    eventMocks.listen.mockImplementation(
      async (_name: string, callback: (event: { payload: McpStatusDto }) => void) => {
        listener = callback;
        return unlisten;
      },
    );
    const { subscribeMcpStatus } = await import('@/lib/tauri');
    const received: McpStatusDto[] = [];
    const off = await subscribeMcpStatus((next) => received.push(next));

    expect(eventMocks.listen).toHaveBeenCalledWith('mcp://status', expect.any(Function));
    const pushed = makeStatus({ state: 'failed', lastError: '端口占用' });
    listener?.({ payload: pushed });
    expect(received).toEqual([pushed]);
    off();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });
});

interface ListenerEntry {
  listener: (event: unknown) => void;
  capture: boolean;
}

class FakeNode {
  nodeType: number;
  nodeName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeNode | null = null;
  childNodes: FakeNode[] = [];
  private listeners = new Map<string, ListenerEntry[]>();

  constructor(nodeType: number, nodeName: string, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }

  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index >= 0 ? (this.parentNode.childNodes[index + 1] ?? null) : null;
  }

  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const index = this.parentNode.childNodes.indexOf(this);
    return index > 0 ? (this.parentNode.childNodes[index - 1] ?? null) : null;
  }

  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null);
  }

  insertBefore<T extends FakeNode>(child: T, refNode: FakeNode | null): T {
    if (child.nodeType === 11) {
      const items = [...child.childNodes];
      for (const item of items) this.insertBefore(item, refNode);
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!refNode) {
      this.childNodes.push(child);
    } else {
      const index = this.childNodes.indexOf(refNode);
      if (index === -1) this.childNodes.push(child);
      else this.childNodes.splice(index, 0, child);
    }
    return child;
  }

  removeChild<T extends FakeNode>(child: T): T {
    const index = this.childNodes.indexOf(child);
    if (index !== -1) {
      this.childNodes.splice(index, 1);
      child.parentNode = null;
    }
    return child;
  }

  addEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | { capture?: boolean },
  ) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type) ?? [];
    list.push({ listener, capture });
    this.listeners.set(type, list);
  }

  removeEventListener(
    type: string,
    listener: (event: unknown) => void,
    options?: boolean | { capture?: boolean },
  ) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((entry) => !(entry.listener === listener && entry.capture === capture)),
    );
  }

  invokeListeners(type: string, event: FakeDomEvent, capturePhase: boolean) {
    const list = [...(this.listeners.get(type) ?? [])];
    for (const entry of list) {
      if (entry.capture !== capturePhase) continue;
      event.currentTarget = this;
      entry.listener(event);
      if (event.stopped) break;
    }
  }

  dispatchEvent(event: FakeDomEvent): boolean {
    event.target = this;
    const path: FakeNode[] = [this];
    let cursor: FakeNode | null = this.parentNode;
    while (cursor) {
      path.push(cursor);
      cursor = cursor.parentNode;
    }
    for (let i = path.length - 1; i >= 0 && !event.stopped; i--) {
      path[i].invokeListeners(event.type, event, true);
    }
    if (event.bubbles) {
      for (let i = 0; i < path.length && !event.stopped; i++) {
        path[i].invokeListeners(event.type, event, false);
      }
    } else if (!event.stopped) {
      this.invokeListeners(event.type, event, false);
    }
    return !event.defaultPrevented;
  }

  get textContent(): string {
    return this.childNodes.map((child) => child.textContent).join('');
  }

  set textContent(next: string) {
    while (this.childNodes.length > 0) {
      this.removeChild(this.childNodes[0]);
    }
    if (next.length > 0) {
      this.appendChild(this.ownerDocument.createTextNode(next));
    }
  }
}

class FakeTextNode extends FakeNode {
  private content: string;

  constructor(nodeType: number, nodeName: string, content: string, ownerDocument: FakeDocument) {
    super(nodeType, nodeName, ownerDocument);
    this.content = content;
  }

  get nodeValue(): string {
    return this.content;
  }

  set nodeValue(next: string) {
    this.content = String(next);
  }

  override get textContent(): string {
    return this.content;
  }

  override set textContent(next: string) {
    this.content = String(next);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  attributes = new Map<string, string>();
  style: Record<string, string> = {};
  selected = false;
  defaultSelected = false;
  private _value = '';
  private _checked = false;
  private _disabled = false;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, tagName.toUpperCase(), ownerDocument);
    this.tagName = tagName.toUpperCase();
    if (this.tagName === 'SELECT') {
      Object.defineProperty(this, 'options', {
        configurable: true,
        get: () =>
          this.childNodes.filter(
            (node): node is FakeElement =>
              node instanceof FakeElement && node.tagName === 'OPTION',
          ),
      });
    }
    if (this.tagName === 'OPTION') {
      Object.defineProperty(this, 'value', {
        configurable: true,
        get: () => this.attributes.get('value') ?? this.textContent,
        set: (next: string) => {
          this.attributes.set('value', String(next));
        },
      });
    }
  }

  get value(): string {
    return this._value;
  }

  set value(next: string) {
    this._value = String(next ?? '');
  }

  get checked(): boolean {
    return this._checked;
  }

  set checked(next: boolean) {
    this._checked = Boolean(next);
  }

  get disabled(): boolean {
    return this._disabled;
  }

  set disabled(next: boolean) {
    this._disabled = Boolean(next);
    if (this._disabled) this.attributes.set('disabled', '');
    else this.attributes.delete('disabled');
  }

  get type(): string {
    return this.attributes.get('type') ?? '';
  }

  set type(next: string) {
    this.attributes.set('type', String(next));
  }

  get id(): string {
    return this.attributes.get('id') ?? '';
  }

  set id(next: string) {
    this.attributes.set('id', String(next));
  }

  get className(): string {
    return this.attributes.get('class') ?? '';
  }

  set className(next: string) {
    this.attributes.set('class', String(next));
  }

  setAttribute(name: string, value: string) {
    const key = name.toLowerCase();
    if (key === 'disabled') {
      this.disabled = true;
      return;
    }
    this.attributes.set(key, String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  removeAttribute(name: string) {
    const key = name.toLowerCase();
    if (key === 'disabled') {
      this.disabled = false;
      return;
    }
    this.attributes.delete(key);
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  set innerHTML(next: string) {
    if (next === '') this.textContent = '';
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }
}

class FakeDomEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  key?: string;
  target: FakeNode | null = null;
  currentTarget: FakeNode | null = null;
  defaultPrevented = false;
  stopped = false;

  constructor(type: string, init: { bubbles?: boolean; cancelable?: boolean; key?: string } = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.key = init.key;
  }

  preventDefault() {
    if (this.cancelable) this.defaultPrevented = true;
  }

  stopPropagation() {
    this.stopped = true;
  }

  stopImmediatePropagation() {
    this.stopped = true;
  }
}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  head: FakeElement;
  activeElement: FakeElement | null = null;
  defaultView: unknown = null;
  oninput: unknown = null;

  constructor() {
    super(9, '#document', null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement('html', this);
    this.head = new FakeElement('head', this);
    this.body = new FakeElement('body', this);
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createElementNS(_ns: string, tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(3, '#text', text, this);
  }

  createComment(text: string): FakeTextNode {
    return new FakeTextNode(8, '#comment', text, this);
  }

  createDocumentFragment(): FakeNode {
    return new FakeNode(11, '#document-fragment', this);
  }
}

function collectElements(root: FakeNode, predicate: (el: FakeElement) => boolean): FakeElement[] {
  const results: FakeElement[] = [];
  for (const child of root.childNodes) {
    if (child instanceof FakeElement) {
      if (predicate(child)) results.push(child);
      results.push(...collectElements(child, predicate));
    }
  }
  return results;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mountMcpModal(onClose = vi.fn()) {
  const fakeDoc = new FakeDocument();
  const copiedTexts: string[] = [];
  const clipboardWrite = vi.fn(async (text: string) => {
    copiedTexts.push(text);
  });
  const FakeIFrameElement = class {};
  const FakeShadowRoot = class {};
  const fakeWindow = {
    document: fakeDoc,
    __TAURI_INTERNALS__: (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__,
    navigator: { userAgent: 'node', clipboard: { writeText: clipboardWrite } },
    location: { protocol: 'http:' },
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLInputElement: FakeElement,
    HTMLSelectElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    ShadowRoot: FakeShadowRoot,
    Node: FakeNode,
    Event: FakeDomEvent,
    KeyboardEvent: FakeDomEvent,
  };
  fakeDoc.defaultView = fakeWindow;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('window', fakeWindow);
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('navigator', fakeWindow.navigator);
  vi.stubGlobal('Element', FakeElement);
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('HTMLInputElement', FakeElement);
  vi.stubGlobal('HTMLSelectElement', FakeElement);
  vi.stubGlobal('HTMLIFrameElement', FakeIFrameElement);
  vi.stubGlobal('ShadowRoot', FakeShadowRoot);
  vi.stubGlobal('Node', FakeNode);

  const { createRoot } = await import('react-dom/client');
  const container = fakeDoc.createElement('div');
  fakeDoc.body.appendChild(container);
  let root!: Root;
  await act(async () => {
    root = createRoot(container as unknown as Element);
    root.render(createElement(McpSettingsModal, { open: true, onClose }));
  });
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }

  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => {
      root.unmount();
    });
  };

  return {
    container,
    copiedTexts,
    clipboardWrite,
    onClose,
    unmount,
    text(): string {
      return container.textContent;
    },
    findButton(label: string): FakeElement {
      const matches = collectElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label,
      );
      if (matches.length === 0) throw new Error(`Button not found: ${label}`);
      return matches[0];
    },
    findButtons(label: string): FakeElement[] {
      return collectElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label,
      );
    },
    findButtonContaining(label: string): FakeElement {
      const matches = collectElements(
        container,
        (el) => el.tagName === 'BUTTON' && el.textContent.includes(label),
      );
      if (matches.length === 0) throw new Error(`Button containing text not found: ${label}`);
      return matches[0];
    },
    findInputById(id: string): FakeElement {
      const matches = collectElements(
        container,
        (el) => el.tagName === 'INPUT' && el.id === id,
      );
      if (matches.length === 0) throw new Error(`Input not found: ${id}`);
      return matches[0];
    },
    findSelectById(id: string): FakeElement {
      const matches = collectElements(
        container,
        (el) => el.tagName === 'SELECT' && el.id === id,
      );
      if (matches.length === 0) throw new Error(`Select not found: ${id}`);
      return matches[0];
    },
    async click(el: FakeElement) {
      if (el.disabled) return;
      await act(async () => {
        el.dispatchEvent(new FakeDomEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
    },
    async typeInput(el: FakeElement, nextValue: string) {
      const descriptor = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value');
      await act(async () => {
        descriptor?.set?.call(el, nextValue);
        el.dispatchEvent(new FakeDomEvent('input', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new FakeDomEvent('change', { bubbles: true, cancelable: true }));
      });
    },
    async changeSelect(el: FakeElement, nextValue: string) {
      const descriptor = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'value');
      await act(async () => {
        descriptor?.set?.call(el, nextValue);
        el.dispatchEvent(new FakeDomEvent('change', { bubbles: true, cancelable: true }));
      });
    },
    async setChecked(el: FakeElement, nextChecked: boolean) {
      const descriptor = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'checked');
      await act(async () => {
        descriptor?.set?.call(el, nextChecked);
        el.dispatchEvent(new FakeDomEvent('click', { bubbles: true, cancelable: true }));
        el.dispatchEvent(new FakeDomEvent('change', { bubbles: true, cancelable: true }));
      });
    },
  };
}

describe('v3 permissions UI and whitelist directory management', () => {
  function enableTauriWithStatus(
    initial: McpStatusDto,
    applyImpl?: (config: McpConfig) => Promise<McpStatusDto>,
  ) {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    let pushListener: ((event: { payload: McpStatusDto }) => void) | undefined;
    eventMocks.listen.mockImplementation(
      async (_name: string, callback: (event: { payload: McpStatusDto }) => void) => {
        pushListener = callback;
        return () => {};
      },
    );
    coreMocks.invoke.mockImplementation((command: string, args?: Record<string, unknown>) => {
      if (command === 'get_mcp_status') return Promise.resolve(initial);
      if (command === 'list_network_interfaces') return Promise.resolve(makeInterfaces());
      if (command === 'apply_mcp_config') {
        const config = (args as { config?: McpConfig } | undefined)?.config;
        if (applyImpl && config) return applyImpl(config);
        return Promise.reject(new Error(`unexpected apply config: ${JSON.stringify(config)}`));
      }
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });
    return {
      async push(next: McpStatusDto) {
        await act(async () => {
          pushListener?.({ payload: next });
          await Promise.resolve();
        });
      },
    };
  }

  it('renders 4 independent permission switches with defaults, warnings and empty whitelist hint', async () => {
    enableTauriWithStatus(makeStatus());
    const dom = await mountMcpModal();
    try {
      const readInfo = dom.findInputById('mcp-permission-read-info');
      const localProcess = dom.findInputById('mcp-permission-local-process');
      const aiTools = dom.findInputById('mcp-permission-ai-tools');
      const fileAccess = dom.findInputById('mcp-permission-file-access');
      expect(readInfo.checked).toBe(true);
      expect(localProcess.checked).toBe(true);
      expect(aiTools.checked).toBe(false);
      expect(fileAccess.checked).toBe(false);

      const text = dom.text();
      for (const label of [
        '只读信息',
        '本地处理与渲染',
        '调用付费 AI 接口',
        '指定目录文件读写',
      ]) {
        expect(text).toContain(label);
      }
      expect(text).toContain('将消耗已配置模型接口额度');
      expect(text).toContain('关闭后立即停止未发出请求并封存历史结果');
      expect(text).toContain('已发出的上游请求无法保证撤销计费');
      expect(text).toContain('取消接口在本地处理开启时仍可终止运行中任务');
      expect(text).toContain('默认禁止覆盖已有文件');
      expect(text).toContain('<data_dir>/exports/');
      expect(text).toContain('尚未添加白名单目录');

      await dom.setChecked(fileAccess, true);
      expect(dom.text()).toContain('已开启「指定目录文件读写」，但白名单目录为空');
      expect(dom.text()).toContain('选择文件夹');
    } finally {
      await dom.unmount();
    }
  });

  it('marks draft dirty when toggling any of the 4 permission bits', async () => {
    const ids = [
      'mcp-permission-read-info',
      'mcp-permission-local-process',
      'mcp-permission-ai-tools',
      'mcp-permission-file-access',
    ];
    for (const id of ids) {
      enableTauriWithStatus(makeStatus());
      const dom = await mountMcpModal();
      try {
        expect(dom.text()).not.toContain('有未应用的更改');
        const input = dom.findInputById(id);
        await dom.setChecked(input, !input.checked);
        expect(dom.text()).toContain('有未应用的更改');
      } finally {
        await dom.unmount();
      }
    }
  });

  it('picks, deduplicates and removes whitelisted directories and surfaces backend validation errors', async () => {
    const appliedConfigs: McpConfig[] = [];
    const backendError = 'MCP 允许访问路径不是目录：/tmp/other';
    enableTauriWithStatus(makeStatus(), (config) => {
      appliedConfigs.push(config);
      return Promise.reject(backendError);
    });
    dialogMocks.open
      .mockResolvedValueOnce('/tmp/allowed')
      .mockResolvedValueOnce('/tmp/allowed')
      .mockResolvedValueOnce('/tmp/other');

    const dom = await mountMcpModal();
    try {
      const pickButton = dom.findButton('选择文件夹');
      await dom.click(pickButton);
      expect(dialogMocks.open).toHaveBeenCalledWith({
        directory: true,
        multiple: false,
        title: '选择允许 MCP 访问的文件夹',
      });
      expect(dom.text()).toContain('/tmp/allowed');
      expect(dom.text()).toContain('有未应用的更改');
      expect(dom.findButtons('移除')).toHaveLength(1);

      await dom.click(dom.findButton('选择文件夹'));
      expect(dom.findButtons('移除')).toHaveLength(1);

      await dom.click(dom.findButton('选择文件夹'));
      expect(dom.findButtons('移除')).toHaveLength(2);
      expect(dom.text()).toContain('/tmp/other');

      await dom.click(dom.findButtons('移除')[0]);
      expect(dom.text()).not.toContain('/tmp/allowed');
      expect(dom.text()).toContain('/tmp/other');
      expect(dom.findButtons('移除')).toHaveLength(1);

      await dom.click(dom.findButton('应用配置'));
      expect(appliedConfigs).toHaveLength(1);
      expect(appliedConfigs[0]).toMatchObject({
        enabled: true,
        bindMode: { kind: 'local_only' },
        port: 8901,
        permissions: {
          readInfo: true,
          localProcess: true,
          aiTools: false,
          fileAccess: false,
        },
        allowedDirectories: ['/tmp/other'],
      });
      expect(dom.text()).toContain(`应用 MCP 配置失败：${backendError}`);
    } finally {
      await dom.unmount();
    }
  });

  it('re-adds a directory removed while the picker was open and marks draft dirty', async () => {
    const pick = deferred<string | null>();
    enableTauriWithStatus(
      makeStatus({
        desiredConfig: makeConfig({ allowedDirectories: ['/tmp/a'] }),
        effectiveConfig: makeConfig({ allowedDirectories: ['/tmp/a'] }),
        allowedDirectories: ['/tmp/a'],
      }),
    );
    dialogMocks.open.mockReturnValueOnce(pick.promise);
    const dom = await mountMcpModal();
    try {
      expect(dom.text()).toContain('/tmp/a');
      await dom.click(dom.findButton('选择文件夹'));
      await dom.click(dom.findButtons('移除')[0]);
      expect(dom.text()).not.toContain('/tmp/a');

      await act(async () => {
        pick.resolve('/tmp/a');
        await pick.promise;
        await Promise.resolve();
      });
      expect(dom.text()).toContain('/tmp/a');
      expect(dom.text()).toContain('有未应用的更改');
    } finally {
      await dom.unmount();
    }
  });

  it('allows only one directory picker dialog at a time and disables the button while pending', async () => {
    const pick = deferred<string | null>();
    enableTauriWithStatus(makeStatus());
    dialogMocks.open.mockReturnValueOnce(pick.promise);
    const dom = await mountMcpModal();
    try {
      await act(async () => {
        const pickButton = dom.findButton('选择文件夹');
        expect(pickButton.disabled).toBe(false);
        pickButton.dispatchEvent(new FakeDomEvent('click', { bubbles: true, cancelable: true }));
        pickButton.dispatchEvent(new FakeDomEvent('click', { bubbles: true, cancelable: true }));
      });
      expect(dialogMocks.open).toHaveBeenCalledTimes(1);
      expect(dom.findButton('选择文件夹').disabled).toBe(true);

      await act(async () => {
        pick.resolve(null);
        await pick.promise;
        await Promise.resolve();
      });
      expect(dom.findButton('选择文件夹').disabled).toBe(false);
    } finally {
      await dom.unmount();
    }
  });

  it('does not mark dirty when a status push already added the picked directory', async () => {
    const pick = deferred<string | null>();
    const tauri = enableTauriWithStatus(
      makeStatus({
        desiredConfig: makeConfig({ allowedDirectories: [] }),
        effectiveConfig: makeConfig({ allowedDirectories: [] }),
        allowedDirectories: [],
      }),
    );
    dialogMocks.open.mockReturnValueOnce(pick.promise);
    const dom = await mountMcpModal();
    try {
      expect(dom.text()).not.toContain('有未应用的更改');
      await dom.click(dom.findButton('选择文件夹'));
      await tauri.push(
        makeStatus({
          desiredConfig: makeConfig({ allowedDirectories: ['/tmp/a'] }),
          effectiveConfig: makeConfig({ allowedDirectories: ['/tmp/a'] }),
          allowedDirectories: ['/tmp/a'],
        }),
      );
      expect(dom.text()).toContain('/tmp/a');
      expect(dom.text()).not.toContain('有未应用的更改');

      await act(async () => {
        pick.resolve('/tmp/a');
        await pick.promise;
        await Promise.resolve();
      });
      expect(dom.text()).toContain('/tmp/a');
      expect(dom.text()).not.toContain('有未应用的更改');
    } finally {
      await dom.unmount();
    }
  });

  it('keeps draft clean and whitelist intact when picker cancels, returns whitespace or rejects', async () => {
    enableTauriWithStatus(
      makeStatus({
        desiredConfig: makeConfig({ allowedDirectories: ['/tmp/a'] }),
        effectiveConfig: makeConfig({ allowedDirectories: ['/tmp/a'] }),
        allowedDirectories: ['/tmp/a'],
      }),
    );
    dialogMocks.open
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce('   ')
      .mockRejectedValueOnce(new Error('dialog exploded'));
    const dom = await mountMcpModal();
    try {
      await dom.click(dom.findButton('选择文件夹'));
      expect(dom.text()).toContain('/tmp/a');
      expect(dom.text()).not.toContain('有未应用的更改');
      expect(dom.text()).not.toContain('选择文件夹失败');

      await dom.click(dom.findButton('选择文件夹'));
      expect(dom.text()).toContain('/tmp/a');
      expect(dom.text()).not.toContain('有未应用的更改');
      expect(dom.text()).not.toContain('选择文件夹失败');

      await dom.click(dom.findButton('选择文件夹'));
      expect(dom.text()).toContain('/tmp/a');
      expect(dom.text()).not.toContain('有未应用的更改');
      expect(dom.text()).toContain('选择文件夹失败：dialog exploded');
    } finally {
      await dom.unmount();
    }
  });

  it('rejects the directory picker cleanly outside a Tauri runtime', async () => {
    await expect(pickAllowedDirectory()).rejects.toThrow('选择文件夹仅在桌面端可用');
    expect(dialogMocks.open).not.toHaveBeenCalled();
  });

  it('shows conservative legacy read-only hint only for effective readInfo without localProcess', async () => {
    const legacy = makeStatus({
      desiredConfig: makeConfig({
        permissions: makePermissions({ localProcess: false }),
      }),
      effectiveConfig: makeConfig({
        permissions: makePermissions({ localProcess: false }),
      }),
      permissions: makePermissions({ localProcess: false }),
      accessMode: 'read_only',
    });
    enableTauriWithStatus(legacy);
    const legacyDom = await mountMcpModal();
    try {
      expect(legacyDom.text()).toContain('检测到旧版只读配置');
      expect(legacyDom.text()).toContain('保守保留「本地处理与渲染」为关闭状态');
    } finally {
      await legacyDom.unmount();
    }

    const disabledLegacy = makeStatus({
      state: 'disabled',
      desiredConfig: makeConfig({
        permissions: makePermissions({ localProcess: false }),
      }),
      effectiveConfig: null,
      effectiveListenAddr: null,
      permissions: makePermissions({ localProcess: false }),
      accessMode: 'read_only',
    });
    enableTauriWithStatus(disabledLegacy);
    const disabledDom = await mountMcpModal();
    try {
      expect(disabledDom.text()).toContain('检测到旧版只读配置');
      expect(disabledDom.text()).toContain('保守保留「本地处理与渲染」为关闭状态');
    } finally {
      await disabledDom.unmount();
    }

    for (const customPermissions of [
      makePermissions({ readInfo: true, localProcess: false, aiTools: true, fileAccess: false }),
      makePermissions({ readInfo: true, localProcess: false, aiTools: false, fileAccess: true }),
    ]) {
      enableTauriWithStatus(
        makeStatus({
          desiredConfig: makeConfig({ permissions: customPermissions }),
          effectiveConfig: makeConfig({ permissions: customPermissions }),
          permissions: customPermissions,
          accessMode: 'read_only',
        }),
      );
      const customDom = await mountMcpModal();
      try {
        expect(customDom.text()).not.toContain('检测到旧版只读配置');
      } finally {
        await customDom.unmount();
      }
    }

    enableTauriWithStatus(makeStatus());
    const modernDom = await mountMcpModal();
    try {
      expect(modernDom.text()).not.toContain('检测到旧版只读配置');
    } finally {
      await modernDom.unmount();
    }
  });

  it('groups tool catalog by 4 tiers with counts and effective enabled state', async () => {
    const tools: McpToolCatalogItem[] = [
      { name: 'app_info', description: '查看应用信息', access: 'read_only', tier: 'read_info' },
      { name: 'probe_video', description: '探测视频规格', access: 'read_only', tier: 'read_info' },
      { name: 'clean_srt', description: '清理 SRT', access: 'read_write', tier: 'local_process' },
      { name: 'translate_subtitle', description: '翻译字幕', access: 'read_write', tier: 'ai_tools' },
      { name: 'read_subtitle_file', description: '读取字幕文件', access: 'read_only', tier: 'file_access' },
    ];
    const effectivePermissions = makePermissions({
      readInfo: true,
      localProcess: false,
      aiTools: true,
      fileAccess: false,
    });
    enableTauriWithStatus(
      makeStatus({
        desiredConfig: makeConfig({ permissions: effectivePermissions }),
        effectiveConfig: makeConfig({ permissions: effectivePermissions }),
        permissions: effectivePermissions,
        accessMode: 'read_only',
        toolCount: tools.length,
        tools,
      }),
    );

    const dom = await mountMcpModal();
    try {
      await dom.click(dom.findButtonContaining('展开查看'));
      const text = dom.text();
      expect(text).toContain('app_info');
      expect(text).toContain('probe_video');
      expect(text).toContain('translate_subtitle');
      expect(text).toContain('read_subtitle_file');
      expect(text).toContain('只读信息');
      expect(text).toContain('本地处理与渲染');
      expect(text).toContain('调用付费 AI 接口');
      expect(text).toContain('指定目录文件读写');
      expect(text).toContain('2 个工具');
      expect((text.match(/1 个工具/g) ?? []).length).toBe(3);
      expect((text.match(/已启用/g) ?? []).length).toBe(2);
      expect((text.match(/未启用/g) ?? []).length).toBe(2);
    } finally {
      await dom.unmount();
    }
  });
});

describe('apply status ordering', () => {
  it('keeps newer failed status push and disabled copy buttons when apply resolves later', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    let pushListener: ((event: { payload: McpStatusDto }) => void) | undefined;
    eventMocks.listen.mockImplementation(async (_name, callback) => {
      pushListener = callback as (event: { payload: McpStatusDto }) => void;
      return () => {};
    });
    const applyDeferred = deferred<McpStatusDto>();
    const initial = makeStatus({
      state: 'running',
      effectiveListenAddr: '127.0.0.1:8901',
      tokenConfigured: true,
    });
    let backendStatus = initial;
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'get_mcp_status') return Promise.resolve(backendStatus);
      if (command === 'list_network_interfaces') return Promise.resolve(makeInterfaces());
      if (command === 'apply_mcp_config') return applyDeferred.promise;
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const dom = await mountMcpModal();
    try {
      await dom.click(dom.findButton('应用配置'));
      const failedPush = makeStatus({
        state: 'failed',
        effectiveListenAddr: null,
        lastError: '端口被占用',
      });
      backendStatus = failedPush;
      await act(async () => {
        pushListener?.({ payload: failedPush });
        await Promise.resolve();
      });
      expect(dom.text()).toContain('异常');
      expect(dom.findButton('复制连接配置（不含密钥）').disabled).toBe(true);
      expect(dom.findButton('复制含 Token 配置').disabled).toBe(true);

      await act(async () => {
        applyDeferred.resolve(
          makeStatus({
            state: 'running',
            effectiveListenAddr: '127.0.0.1:8901',
            tokenConfigured: true,
          }),
        );
        await applyDeferred.promise;
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(dom.text()).toContain('异常');
      expect(dom.text()).not.toContain('http://127.0.0.1:8901/mcp');
      expect(dom.text()).toContain('未监听（请先启用并应用服务）');
      expect(dom.findButton('复制连接配置（不含密钥）').disabled).toBe(true);
      expect(dom.findButton('复制含 Token 配置').disabled).toBe(true);
    } finally {
      await dom.unmount();
    }
  });

  it('reconciles with getMcpStatus when a stale push races a successful apply', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    let pushListener: ((event: { payload: McpStatusDto }) => void) | undefined;
    eventMocks.listen.mockImplementation(async (_name, callback) => {
      pushListener = callback as (event: { payload: McpStatusDto }) => void;
      return () => {};
    });
    const applyDeferred = deferred<McpStatusDto>();
    const initial = makeStatus({
      state: 'running',
      desiredConfig: makeConfig({ enabled: true, port: 8901 }),
      effectiveConfig: makeConfig({ enabled: true, port: 8901 }),
      effectiveListenAddr: '127.0.0.1:8901',
      tokenConfigured: true,
    });
    const reconciled = makeStatus({
      state: 'running',
      desiredConfig: makeConfig({ enabled: true, port: 8902 }),
      effectiveConfig: makeConfig({ enabled: true, port: 8902 }),
      effectiveListenAddr: '127.0.0.1:8902',
      tokenConfigured: true,
    });
    let statusCalls = 0;
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'get_mcp_status') {
        statusCalls += 1;
        return Promise.resolve(statusCalls === 1 ? initial : reconciled);
      }
      if (command === 'list_network_interfaces') return Promise.resolve(makeInterfaces());
      if (command === 'apply_mcp_config') return applyDeferred.promise;
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const dom = await mountMcpModal();
    try {
      await dom.typeInput(dom.findInputById('mcp-port'), '8902');
      expect(dom.text()).toContain('有未应用的更改');
      await dom.click(dom.findButton('应用配置'));

      // 模拟旧 running/8901 推送在 apply 在途时迟到。
      await act(async () => {
        pushListener?.({ payload: initial });
        await Promise.resolve();
      });
      expect(dom.text()).toContain('有未应用的更改');

      await act(async () => {
        applyDeferred.resolve(reconciled);
        await applyDeferred.promise;
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(statusCalls).toBeGreaterThanOrEqual(2);
      expect(dom.findInputById('mcp-port').value).toBe('8902');
      expect(dom.text()).toContain('http://127.0.0.1:8902/mcp');
      expect(dom.text()).not.toContain('http://127.0.0.1:8901/mcp');
      expect(dom.text()).not.toContain('有未应用的更改');
      expect(dom.findButton('复制连接配置（不含密钥）').disabled).toBe(false);
    } finally {
      await dom.unmount();
    }
  });

  it('applies response status and clears dirty draft when no push arrives', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    eventMocks.listen.mockImplementation(async () => () => {});
    const applyDeferred = deferred<McpStatusDto>();
    const initial = makeStatus({
      state: 'disabled',
      desiredConfig: makeConfig({ enabled: false, port: 8901 }),
      effectiveConfig: null,
      effectiveListenAddr: null,
      tokenConfigured: true,
    });
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'get_mcp_status') return Promise.resolve(initial);
      if (command === 'list_network_interfaces') return Promise.resolve(makeInterfaces());
      if (command === 'apply_mcp_config') return applyDeferred.promise;
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const dom = await mountMcpModal();
    try {
      await dom.typeInput(dom.findInputById('mcp-port'), '8902');
      expect(dom.text()).toContain('有未应用的更改');
      await dom.click(dom.findButton('应用配置'));
      expect(dom.text()).toContain('有未应用的更改');

      await act(async () => {
        applyDeferred.resolve(
          makeStatus({
            state: 'running',
            desiredConfig: makeConfig({ enabled: true, port: 8902 }),
            effectiveConfig: makeConfig({ enabled: true, port: 8902 }),
            effectiveListenAddr: '127.0.0.1:8902',
            tokenConfigured: true,
          }),
        );
        await applyDeferred.promise;
        await Promise.resolve();
      });
      expect(dom.text()).toContain('运行中');
      expect(dom.text()).not.toContain('有未应用的更改');
      expect(dom.text()).toContain('http://127.0.0.1:8902/mcp');
    } finally {
      await dom.unmount();
    }
  });
});

describe('token copy after unmount', () => {
  it('never copies stale token after unmount/remount/rotation and does not fetch on reopen', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    eventMocks.listen.mockImplementation(async () => () => {});
    const tokenDeferred1 = deferred<{ token: string }>();
    const tokenDeferred2 = deferred<{ token: string }>();
    let tokenCalls = 0;
    const rotateDeferred = deferred<{ token: string }>();
    const initial = makeStatus({
      state: 'running',
      effectiveListenAddr: '127.0.0.1:8901',
      tokenConfigured: true,
    });
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'get_mcp_status') return Promise.resolve(initial);
      if (command === 'list_network_interfaces') return Promise.resolve(makeInterfaces());
      if (command === 'get_mcp_token') {
        tokenCalls += 1;
        return tokenCalls === 1 ? tokenDeferred1.promise : tokenDeferred2.promise;
      }
      if (command === 'rotate_mcp_token') return rotateDeferred.promise;
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const first = await mountMcpModal();
    await first.click(first.findButton('复制 Token'));
    await first.click(first.findButton('复制含 Token 配置'));
    expect(tokenCalls).toBe(2);
    await first.unmount();

    const second = await mountMcpModal();
    try {
      expect(tokenCalls).toBe(2);
      await second.click(second.findButton('重置 Token'));
      await second.click(second.findButton('确认重置'));
      await act(async () => {
        rotateDeferred.resolve({ token: 'new-token' });
        await rotateDeferred.promise;
        await Promise.resolve();
      });
      expect(second.text()).toContain('旧 Token 已失效，请同步更新客户端配置');

      await act(async () => {
        tokenDeferred1.resolve({ token: 'old-token' });
        tokenDeferred2.resolve({ token: 'old-token' });
        await Promise.all([tokenDeferred1.promise, tokenDeferred2.promise]);
        await Promise.resolve();
      });
      expect(first.copiedTexts).toEqual([]);
      expect(second.copiedTexts).toEqual([]);
      expect(second.clipboardWrite).not.toHaveBeenCalled();
    } finally {
      await second.unmount();
    }
  });
});

describe('effective plaintext warning', () => {
  it('keeps warning and LAN URL copyable while draft is local_only, then clears on loopback push', async () => {
    coreMocks.isTauri.mockReturnValue(true);
    vi.stubGlobal('__TAURI_INTERNALS__', { invoke: vi.fn() });
    let pushListener: ((event: { payload: McpStatusDto }) => void) | undefined;
    eventMocks.listen.mockImplementation(async (_name, callback) => {
      pushListener = callback as (event: { payload: McpStatusDto }) => void;
      return () => {};
    });
    const lanConfig = makeConfig({
      enabled: true,
      bindMode: { kind: 'interface_ip', ip: '192.168.1.20' },
      port: 8901,
    });
    const initial = makeStatus({
      state: 'running',
      desiredConfig: lanConfig,
      effectiveConfig: lanConfig,
      effectiveListenAddr: '192.168.1.20:8901',
      tokenConfigured: true,
    });
    coreMocks.invoke.mockImplementation((command: string) => {
      if (command === 'get_mcp_status') return Promise.resolve(initial);
      if (command === 'list_network_interfaces') return Promise.resolve(makeInterfaces());
      return Promise.reject(new Error(`unexpected command: ${command}`));
    });

    const dom = await mountMcpModal();
    try {
      expect(dom.text()).toContain('当前服务正在通过明文 HTTP');
      await dom.changeSelect(dom.findSelectById('mcp-bind-address'), 'local');
      expect(dom.text()).toContain('http://192.168.1.20:8901/mcp');
      expect(dom.findButton('复制连接配置（不含密钥）').disabled).toBe(false);
      expect(dom.text()).toContain('当前服务正在通过明文 HTTP');
      expect(dom.text()).not.toContain('当前选择普通局域网/其他网卡 IP');

      await act(async () => {
        pushListener?.({
          payload: makeStatus({
            state: 'running',
            desiredConfig: makeConfig({ enabled: true, bindMode: { kind: 'local_only' } }),
            effectiveConfig: makeConfig({ enabled: true, bindMode: { kind: 'local_only' } }),
            effectiveListenAddr: '127.0.0.1:8901',
            tokenConfigured: true,
          }),
        });
        await Promise.resolve();
      });
      expect(dom.text()).not.toContain('当前服务正在通过明文 HTTP');
      expect(dom.text()).toContain('http://127.0.0.1:8901/mcp');
    } finally {
      await dom.unmount();
    }
  });
});
