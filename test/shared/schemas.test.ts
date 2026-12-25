import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  AbsolutePathSchema,
  AppJobActionInputSchema,
  AppProbeEnginesInputSchema,
  AppSaveConfigInputSchema,
  AppSnapshotOutputSchema,
  CodexModelSlugSchema,
  DAEMON_ROUTES,
  DashboardInputSchema,
  DashboardUrlSchema,
  DetailInputSchema,
  DispatchInputSchema,
  InternalDispatchRequestSchema,
  InternalTasksSchema,
  InternalWaitRequestSchema,
  ListModelsInputSchema,
  NonEmptyStringSchema,
  PublicDispatchTaskInputSchema,
  PublicTasksSchema,
  SadockError,
  UiSafeConfigPatchSchema,
  ValidateInputSchema,
  WaitInputSchema,
  parseUiSafeConfigPatch,
} from '../../src/shared/index.js';

function makeTask(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'worker',
    engine: 'codex',
    model: 'gpt-test',
    prompt: 'Implement the requested change',
    cwd: '/repo',
    permission_mode: 'workspace-write',
    idempotency_key: 'key-1',
    ...overrides,
  };
}

function makeTrust() {
  return {
    host: 'agy',
    env_depth: 1,
    env_parent_job_id: 'parent-job',
    capability_token: 'bridge-capability',
  };
}

const publicToolCases = [
  ['sadock_validate', ValidateInputSchema, { tasks: [makeTask()] }],
  ['sadock_dispatch', DispatchInputSchema, { tasks: [makeTask()] }],
  ['sadock_wait', WaitInputSchema, { job_ids: ['job-1'] }],
  ['sadock_list_models', ListModelsInputSchema, {}],
  ['sadock_detail', DetailInputSchema, { job_id: 'job-1' }],
  ['sadock_dashboard', DashboardInputSchema, {}],
] as const;

const untrustedPublicFields: ReadonlyArray<readonly [string, unknown]> = [
  ['subagent_depth', 0],
  ['parent_job_id', 'attacker-parent'],
  ['host', 'agy'],
  ['metadata', { test_hook: true }],
  ['unrecognized_field', 'must not be stripped or ignored'],
  ['engine', 'mock'],
];

describe('PRD §3.1 / §4.3 / §7 Gate 5 public-vs-internal trust boundary', () => {
  it('rejects trust controls, mock engine, metadata, and unknown keys on every public tool', () => {
    for (const [toolName, schema, baseline] of publicToolCases) {
      for (const [field, value] of untrustedPublicFields) {
        assert.equal(
          schema.safeParse({ ...baseline, [field]: value }).success,
          false,
          `${toolName} must reject top-level ${field}`,
        );
      }
    }
  });

  it('rejects trusted-looking and unknown fields inside every public dispatch task', () => {
    const taskFields: ReadonlyArray<readonly [string, unknown]> = [
      ['subagent_depth', 0],
      ['parent_job_id', 'attacker-parent'],
      ['host', 'agy'],
      ['metadata', { test_hook: true }],
      ['unrecognized_field', 'must not be stripped or ignored'],
      ['engine', 'mock'],
    ];
    for (const [field, value] of taskFields) {
      const tasks = [makeTask({ [field]: value })];
      assert.equal(ValidateInputSchema.safeParse({ tasks }).success, false, `validate task accepts ${field}`);
      assert.equal(DispatchInputSchema.safeParse({ tasks }).success, false, `dispatch task accepts ${field}`);
    }
  });

  it('allows trust envelopes and internal mock/metadata fields only on internal requests', () => {
    const dispatch = InternalDispatchRequestSchema.safeParse({
      tasks: [makeTask({ engine: 'mock', metadata: { test_hook: true, fixture: 7 } })],
      trust: makeTrust(),
    });
    assert.equal(dispatch.success, true);
    if (dispatch.success) {
      assert.equal(dispatch.data.trust.env_depth, 1);
      assert.equal(dispatch.data.tasks[0]?.engine, 'mock');
      assert.deepEqual(dispatch.data.tasks[0]?.metadata, { test_hook: true, fixture: 7 });
    }

    const wait = InternalWaitRequestSchema.safeParse({ job_ids: ['job-1'], trust: makeTrust() });
    assert.equal(wait.success, true);
    if (wait.success) assert.deepEqual(wait.data.trust, makeTrust());
  });
});

describe('PRD §3.1 batch and scalar boundaries', () => {
  it('requires exactly one inline prompt or absolute prompt_file without wrapping task object schemas', () => {
    const fileTask = makeTask({ prompt: undefined, prompt_file: '/repo/prompt.md' });
    const noPrompt = makeTask({ prompt: undefined });
    const bothPrompts = makeTask({ prompt_file: '/repo/prompt.md' });
    assert.equal(Object.hasOwn(PublicDispatchTaskInputSchema.shape, 'prompt'), true);
    assert.equal(Object.hasOwn(PublicDispatchTaskInputSchema.shape, 'prompt_file'), true);
    assert.equal(PublicTasksSchema.safeParse([fileTask]).success, true);
    assert.equal(PublicTasksSchema.safeParse([noPrompt]).success, false);
    assert.equal(PublicTasksSchema.safeParse([bothPrompts]).success, false);
    assert.equal(InternalTasksSchema.safeParse([fileTask]).success, true);
    assert.equal(InternalTasksSchema.safeParse([noPrompt]).success, false);
    assert.equal(InternalTasksSchema.safeParse([bothPrompts]).success, false);
  });

  it('admits task stream timeout bounds and the explicit non-whitelisted opt-in', () => {
    assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ stream_idle_timeout_sec: 1 })).success, true);
    assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ stream_idle_timeout_sec: 3600 })).success, true);
    assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ stream_idle_timeout_sec: 3601 })).success, false);
    assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ allow_non_whitelisted: true })).success, true);
    assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ allow_non_whitelisted: 'yes' })).success, false);
  });

  it('accepts task batches from 1 through 12 and rejects empty or oversized batches', () => {
    const tasks = Array.from({ length: 13 }, (_, index) => makeTask({
      idempotency_key: `key-${index}`,
      write_paths: [`/repo/shard-${index}`],
    }));
    assert.equal(PublicTasksSchema.safeParse([]).success, false);
    assert.equal(PublicTasksSchema.safeParse(tasks.slice(0, 1)).success, true);
    assert.equal(PublicTasksSchema.safeParse(tasks.slice(0, 12)).success, true);
    assert.equal(PublicTasksSchema.safeParse(tasks).success, false);
  });

  it('rejects duplicate idempotency keys within one public batch', () => {
    const tasks = [
      makeTask({ idempotency_key: 'duplicate', write_paths: ['/repo/shard-0'] }),
      makeTask({ idempotency_key: 'duplicate', name: 'second', write_paths: ['/repo/shard-1'] }),
    ];
    assert.equal(PublicTasksSchema.safeParse(tasks).success, false);
    assert.equal(ValidateInputSchema.safeParse({ tasks }).success, false);
    assert.equal(DispatchInputSchema.safeParse({ tasks }).success, false);
  });

  it('rejects whitespace-only values in NonEmptyString fields', () => {
    assert.equal(NonEmptyStringSchema.safeParse('   ').success, false);
    for (const field of ['name', 'model', 'prompt', 'idempotency_key']) {
      assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ [field]: '   ' })).success, false, `${field} accepted whitespace`);
    }
    assert.equal(DetailInputSchema.safeParse({ job_id: '   ' }).success, false);
    assert.equal(DetailInputSchema.safeParse({ session_id: '   ' }).success, false);
    assert.equal(WaitInputSchema.safeParse({ job_ids: ['   '] }).success, false);
  });

  it('requires DetailInputSchema to identify a job or session', () => {
    assert.equal(DetailInputSchema.safeParse({}).success, false);
    assert.equal(DetailInputSchema.safeParse({ sections: ['summary'] }).success, false);
    assert.equal(DetailInputSchema.safeParse({ job_id: 'job-1' }).success, true);
    assert.equal(DetailInputSchema.safeParse({ session_id: 'session-1' }).success, true);
  });
});

describe('PRD §3.1 / §2.3 cross-platform absolute paths and mutually-exclusive write sets', () => {
  it('rejects relative, drive-relative, root-relative, and NUL-containing cwd and write paths', () => {
    const invalidPaths = ['./a', 'src/x', String.raw`\foo`, String.raw`C:repo\a`, '/repo/a\0b'];
    for (const path of invalidPaths) {
      assert.equal(AbsolutePathSchema.safeParse(path).success, false, `absolute-path schema accepted ${JSON.stringify(path)}`);
      assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ cwd: path })).success, false, `cwd accepted ${JSON.stringify(path)}`);
      assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ write_paths: [path] })).success, false, `write_paths accepted ${JSON.stringify(path)}`);
    }
  });

  it('accepts POSIX, drive-absolute slash/backslash, and UNC paths as cwd and write paths', () => {
    const validPaths = ['/repo/a', String.raw`C:\repo\a`, 'C:/repo/a', String.raw`\\server\share\dir`];
    for (const path of validPaths) {
      assert.equal(AbsolutePathSchema.safeParse(path).success, true, `absolute-path schema rejected ${JSON.stringify(path)}`);
      assert.equal(PublicDispatchTaskInputSchema.safeParse(makeTask({ cwd: path, write_paths: [path] })).success, true, `task rejected ${JSON.stringify(path)}`);
    }
  });

  it('rejects Win32 device and extended-length path prefixes', () => {
    const devicePaths = [String.raw`\\?\C:\repo`, '//?/C:/repo', String.raw`\\.\PhysicalDrive0`, '//./pipe/sadock'];
    for (const path of devicePaths) {
      assert.equal(AbsolutePathSchema.safeParse(path).success, false, `absolute-path schema accepted ${JSON.stringify(path)}`);
    }
  });

  it('rejects exact, ancestor/descendant, normalized, case-folded, and Unicode-normalized write collisions', () => {
    const overlappingPairs: ReadonlyArray<readonly [string, string]> = [
      ['/repo/src', '/repo/src'],
      ['/repo/src', '/repo/src/a.ts'],
      ['/repo/src/', '/repo/src'],
      ['/repo/x/../src', '/repo/src/b.ts'],
      ['/Repo/Src', '/repo/src/c.ts'],
      [String.raw`C:\Work\A`, 'c:/work/a/b.ts'],
      ['/repo/caf\u00e9', '/repo/cafe\u0301/file.ts'],
    ];
    for (const [pathA, pathB] of overlappingPairs) {
      const tasks = [
        makeTask({ idempotency_key: 'left', write_paths: [pathA] }),
        makeTask({ idempotency_key: 'right', write_paths: [pathB] }),
      ];
      assert.equal(PublicTasksSchema.safeParse(tasks).success, false, `overlap was missed: ${pathA} vs ${pathB}`);
    }
  });

  it('rejects write collisions through double-leading-slash POSIX aliases', () => {
    const path = '/Users/example/repo/src';
    for (const alias of ['//Users/example/repo/src', '//Users/example/repo/src/a.ts']) {
      const tasks = [
        makeTask({ idempotency_key: 'left', write_paths: [path] }),
        makeTask({ idempotency_key: 'right', write_paths: [alias] }),
      ];
      assert.equal(PublicTasksSchema.safeParse(tasks).success, false, `overlap was missed: ${path} vs ${alias}`);
    }
  });

  it('rejects UNC write collisions across slash styles', () => {
    const tasks = [
      makeTask({ idempotency_key: 'left', write_paths: [String.raw`\\server\share\dir`] }),
      makeTask({ idempotency_key: 'right', write_paths: ['//server/share/dir/file.ts'] }),
    ];
    assert.equal(PublicTasksSchema.safeParse(tasks).success, false);
  });

  it('does not treat adjacent prefixes or read-only tasks as write conflicts', () => {
    const adjacent = [
      makeTask({ idempotency_key: 'left', write_paths: ['/work/a'] }),
      makeTask({ idempotency_key: 'right', write_paths: ['/work/ab'] }),
    ];
    assert.equal(PublicTasksSchema.safeParse(adjacent).success, true);

    const readOnly = [
      makeTask({ idempotency_key: 'left', permission_mode: 'read-only', write_paths: ['/repo/src'] }),
      makeTask({ idempotency_key: 'right', permission_mode: 'read-only', write_paths: ['/repo/src/a.ts'] }),
    ];
    assert.equal(PublicTasksSchema.safeParse(readOnly).success, true);
  });

  it('allows omitted write_paths when only one task is writable', () => {
    const writer = makeTask({ idempotency_key: 'writer' });
    assert.equal(PublicTasksSchema.safeParse([writer]).success, true);

    const mixed = [
      makeTask({ idempotency_key: 'reader-1', permission_mode: 'read-only' }),
      writer,
      makeTask({ idempotency_key: 'reader-2', permission_mode: 'read-only' }),
    ];
    assert.equal(PublicTasksSchema.safeParse(mixed).success, true);
  });

  it('rejects explicit empty write_paths for a single writable task', () => {
    assert.equal(PublicTasksSchema.safeParse([makeTask({ write_paths: [] })]).success, false);
  });

  it('fails closed when exactly one parallel writable task omits write_paths', () => {
    const declared = makeTask({ idempotency_key: 'declared', write_paths: ['/repo/shard-0'] });
    const omitted = makeTask({ idempotency_key: 'omitted' });
    assert.equal(PublicTasksSchema.safeParse([omitted, declared]).success, false, 'first writer omits write_paths');
    assert.equal(PublicTasksSchema.safeParse([declared, omitted]).success, false, 'second writer omits write_paths');
  });

  it('fails closed when parallel writable tasks omit write_paths', () => {
    const tasks = [
      makeTask({ idempotency_key: 'left' }),
      makeTask({ idempotency_key: 'right', name: 'second' }),
    ];
    assert.equal(PublicTasksSchema.safeParse(tasks).success, false, 'unbounded writers bypass mutual-exclusion admission');
  });

  it('fails closed when parallel writable tasks declare empty write_paths', () => {
    const tasks = [
      makeTask({ idempotency_key: 'left', write_paths: [] }),
      makeTask({ idempotency_key: 'right', name: 'second', write_paths: [] }),
    ];
    assert.equal(PublicTasksSchema.safeParse(tasks).success, false, 'empty write sets bypass mutual-exclusion admission');
  });
});

describe('PRD §5.2 dashboard URL token-leakage boundary', () => {
  it('accepts only a bare 127.0.0.1 dashboard URL with a trailing slash', () => {
    assert.equal(DashboardUrlSchema.safeParse('http://127.0.0.1:47621/').success, true);
    for (const url of [
      'http://127.0.0.1:47621/#code=launch-secret',
      'http://127.0.0.1:47621/?token=session-secret',
      'http://user:pass@127.0.0.1:47621/',
      'http://localhost:47621/',
      'http://127.0.0.2:47621/',
      'http://127.0.0.1:47621',
    ]) {
      assert.equal(DashboardUrlSchema.safeParse(url).success, false, `unsafe dashboard URL accepted: ${url}`);
    }
  });
});

describe('PRD §3.2 / §5.2 app-private tools and anti-RCE contracts', () => {
  it('throws the canonical forbidden-binary SadockError for UI config patches', () => {
    assert.throws(
      () => parseUiSafeConfigPatch({ engines_bin: { codex: '/tmp/attacker-binary' } }),
      (error: unknown) => error instanceof SadockError
        && error.code === 'FORBIDDEN_UI_BINARY_EDIT'
        && error.statusCode === 403,
    );
  });

  it('rejects engines_bin in app_save_config patches', () => {
    assert.equal(
      AppSaveConfigInputSchema.safeParse({
        config_version: 0,
        patch: { engines_bin: { codex: '/tmp/attacker-binary' } },
      }).success,
      false,
    );
  });

  it('rejects reserved property names as UI channel keys', () => {
    const validPatch = { channels: { primary: {} } };
    assert.equal(UiSafeConfigPatchSchema.safeParse(validPatch).success, true);
    assert.doesNotThrow(() => parseUiSafeConfigPatch(validPatch));

    const protoPatch: unknown = JSON.parse('{"channels":{"__proto__":{}}}');
    const patches: ReadonlyArray<readonly [string, unknown]> = [
      ['constructor', { channels: { constructor: {} } }],
      ['prototype', { channels: { prototype: {} } }],
      ['__proto__', protoPatch],
    ];
    for (const [key, patch] of patches) {
      assert.equal(UiSafeConfigPatchSchema.safeParse(patch).success, false, `schema accepted channel key ${key}`);
      assert.throws(() => parseUiSafeConfigPatch(patch), `parser accepted channel key ${key}`);
    }
  });

  it('requires target_id for each app job action other than cancel_all', () => {
    for (const action of ['cancel', 'retry', 'reset_breaker'] as const) {
      assert.equal(AppJobActionInputSchema.safeParse({ action }).success, false, `${action} accepted no target_id`);
      assert.equal(AppJobActionInputSchema.safeParse({ action, target_id: 'target-1' }).success, true);
    }
    assert.equal(AppJobActionInputSchema.safeParse({ action: 'cancel_all' }).success, true);
  });

  it('requires tokens in app snapshot output', () => {
    const snapshot = {
      snapshot_version: 1,
      generated_at: '2026-01-01T00:00:00.000Z',
      daemon: {
        pid: 1,
        host: '127.0.0.1',
        port: 47621,
        started_at: '2026-01-01T00:00:00.000Z',
        version: '0.0.1',
        base_url: 'http://127.0.0.1:47621/',
      },
      slots: { active: 0, queued: 0, max: 12 },
      channels: [],
      jobs: [],
      totals: { total_jobs: 0, succeeded: 0, failed: 0, cancelled: 0, running: 0 },
      tokens: {},
    };
    assert.equal(AppSnapshotOutputSchema.safeParse(snapshot).success, true);
    const { tokens: _tokens, ...withoutTokens } = snapshot;
    assert.equal(AppSnapshotOutputSchema.safeParse(withoutTokens).success, false);
  });

  it('publishes the health and single-use auth-exchange routes', () => {
    assert.equal(DAEMON_ROUTES.HEALTHZ, '/healthz');
    assert.equal(DAEMON_ROUTES.AUTH_EXCHANGE, '/auth/exchange');
  });

  it('rejects leading flags, control characters, and overly long slugs in CodexModelSlugSchema', () => {
    for (const invalid of ['-flag', '  --model', 'model\nname', 'model\rname', 'model\0name', 'a'.repeat(257)]) {
      assert.equal(CodexModelSlugSchema.safeParse(invalid).success, false, `accepted ${JSON.stringify(invalid)}`);
      assert.equal(UiSafeConfigPatchSchema.safeParse({ codex: { probe_model: invalid } }).success, false);
      assert.equal(AppProbeEnginesInputSchema.safeParse({ codex_model: invalid }).success, false);
    }
    assert.equal(UiSafeConfigPatchSchema.safeParse({ codex: { probe_model: 'relay/model-a' } }).success, true);
    assert.equal(UiSafeConfigPatchSchema.safeParse({ codex: { probe_model: null } }).success, true);
    assert.equal(AppProbeEnginesInputSchema.safeParse({ verify_sandbox: true, codex_model: 'relay/model-a' }).success, true);
  });
});
