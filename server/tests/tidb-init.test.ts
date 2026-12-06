import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const mocks = vi.hoisted(() => ({ connect: vi.fn(), query: vi.fn(), end: vi.fn(), destroy: vi.fn(), spawn: vi.fn() }));
vi.mock('mariadb', () => ({ default: { createConnection: mocks.connect } }));
vi.mock('node:child_process', () => ({ spawnSync: mocks.spawn }));
import { initializeTidb, loadTidbInitializationPlan, TidbInitializationError } from '../src/lib/tidb-init';

const directory = fileURLToPath(new URL('../prisma/migrations', import.meta.url));
const database = 'isolated_tidb_test';
const url = `mysql://synthetic:must-not-be-logged@db.example.test:4000/${database}?ssl=true&sslaccept=strict`;
const temporary: string[] = [];
const settings = { version: '8.0.11-TiDB-v8.5.3-serverless', tableCase: 2, acquired: 1, existing: [] as object[] };
const executedSql: string[] = [];
const ddlCalls = () => mocks.query.mock.calls.filter(([sql]) => String(sql).startsWith('--') || String(sql).startsWith('ALTER') || String(sql).startsWith('CREATE'));

beforeEach(() => {
  vi.clearAllMocks();
  settings.version = '8.0.11-TiDB-v8.5.3-serverless'; settings.tableCase = 2; settings.acquired = 1; settings.existing = [];
  mocks.end.mockResolvedValue(undefined);
  mocks.connect.mockResolvedValue({ query: mocks.query, end: mocks.end, destroy: mocks.destroy });
  executedSql.length = 0;
  mocks.spawn.mockImplementation((_node, args: string[]) => {
    if (args.includes('execute')) executedSql.push(fs.readFileSync(args[args.indexOf('--file') + 1], 'utf8'));
    return { status: 0, stdout: '', stderr: '' };
  });
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.startsWith('SELECT VERSION')) return [{ version: settings.version, tableCase: settings.tableCase }];
    if (sql.includes('GET_LOCK')) return [{ acquired: settings.acquired }];
    if (sql.includes('information_schema.TABLES')) return settings.existing;
    if (sql.includes('SELECT migration_name')) return loadTidbInitializationPlan().map(migration => ({
      migration_name: migration.name, checksum: migration.checksum, finished_at: new Date(), rolled_back_at: null,
    }));
    return { affectedRows: 0 };
  });
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const item of temporary.splice(0)) fs.rmSync(item, { recursive: true, force: true });
});

function fixture() {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cba-tidb-unit-'));
  temporary.push(folder); fs.cpSync(directory, folder, { recursive: true }); return folder;
}

describe('TiDB 一次性初始化计划', () => {
  it('校验全部 17 个原文件，仅在内存拆分四处依赖 DDL，保持原始校验和', () => {
    const plan = loadTidbInitializationPlan();
    expect(plan).toHaveLength(17);
    const changed = plan.filter(migration => {
      const original = fs.readFileSync(path.join(directory, migration.name, 'migration.sql'), 'utf8');
      expect(createHash('sha256').update(original).digest('hex')).toBe(migration.checksum);
      return original !== migration.sql;
    });
    expect(changed.map(migration => migration.name)).toEqual([plan[11].name, plan[12].name, plan[13].name, plan[14].name]);
    expect(plan[11].sql).toContain('AFTER `billId`;\n\nALTER TABLE `BillTransaction`\n  ADD COLUMN `dailyMailLogId`');
    expect(plan[12].sql).toContain('`businessRelationDate` DATETIME(3) NULL;\n\nALTER TABLE `Card`');
    expect(plan[13].sql).toContain('DROP INDEX `UpgradeTaskItem_taskId_accountId_uid_key`;\n\nALTER TABLE `UpgradeTaskItem`');
    expect(plan[13].sql).toContain('DROP COLUMN `parserId`;\n\nALTER TABLE `UpgradeTaskItem`');
    expect(plan[14].sql).toContain('ADD COLUMN `deliveryKey` VARCHAR(191) NULL;\n\nALTER TABLE `NotificationChannel`');
    expect(plan[14].sql).toContain('DROP INDEX `NotificationChannel_type_key`;\n\nALTER TABLE');
  });
  it('锁定真实空库验证过的完整兼容 SQL，不仅比较局部子串或计划自身', () => {
    const plan = loadTidbInitializationPlan();
    const golden = [
      [11, '7b8c3982aa24924134dc76b232397d85b66d67c792ff2d79504c4409756a53e7'],
      [12, '342b01ce766afd4da18f25ecfc8aaf23d9d018cb8aa0a034ef6193116714c3b4'],
      [13, 'a17b0de0e9c7cf4541da84de80fbf3131bfb80fe06692d6187da9c9a61f850f1'],
      [14, '4df04555b2e02f93903552b99c29c4b0e893f82f9d6f39ce78a010c778002400'],
    ] as const;
    for (const [index, expected] of golden) expect(createHash('sha256').update(plan[index].sql).digest('hex')).toBe(expected);
  });
  it('未知、缺失的迁移必须先失败', () => {
    const folder = fixture(); fs.mkdirSync(path.join(folder, 'future_unreviewed'));
    expect(() => loadTidbInitializationPlan(folder)).toThrow('迁移列表');
    fs.rmSync(path.join(folder, 'future_unreviewed'), { recursive: true });
    fs.rmSync(path.join(folder, '0001_init'), { recursive: true });
    expect(() => loadTidbInitializationPlan(folder)).toThrow('迁移列表');
  });
  it('任何历史文件变化都拒绝，尚未建立连接', async () => {
    vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('unreviewed SQL');
    await expect(initializeTidb(url, database)).rejects.toThrow('校验和不匹配');
    expect(mocks.connect).not.toHaveBeenCalled();
  });
});

describe('初始化前的防误操作边界', () => {
  it('不回落到应用 DATABASE_URL，也不猜测数据库确认值', async () => {
    vi.stubEnv('DATABASE_URL', url);
    await expect(initializeTidb(undefined, database)).rejects.toThrow('TIDB_INIT_URL');
    await expect(initializeTidb(url, undefined)).rejects.toThrow('TIDB_INIT_DATABASE');
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it.each(['not-a-url', url + '&ssl=false', url + '&sslcert=/missing/certificate.pem'])('配置错误仍返回安全、可操作的初始化错误：%s', async invalid => {
    await expect(initializeTidb(invalid, database)).rejects.toBeInstanceOf(TidbInitializationError);
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it('拒绝不匹配库名、系统库和非法确认值', async () => {
    await expect(initializeTidb(url, 'another_app')).rejects.toThrow('匹配');
    await expect(initializeTidb(url, 'unsafe`name')).rejects.toThrow('匹配');
    await expect(initializeTidb(url.replace(database, 'mysql'), 'mysql')).rejects.toThrow('系统库');
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it.each(['socket=/another-app/mysql.sock', 'socketPath=/another-app/mysql.sock', 'schema=another_app', 'host=another-app'])('拒绝会让预检与 Prisma 产生目标歧义的参数：%s', async query => {
    await expect(initializeTidb(url + '&' + query, database)).rejects.toThrow('不支持的参数');
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it.each(['', '?ssl=false', '?sslaccept=accept_invalid_certs'])('拒绝非严格 TLS：%s', async query => {
    await expect(initializeTidb(url.split('?')[0] + query, database)).rejects.toThrow('TLS');
    expect(mocks.connect).not.toHaveBeenCalled();
  });
  it.each(['8.4.0', '8.0.11-TiDB-v8.5.4-serverless'])('拒绝未验证的数据库/版本：%s', async version => {
    settings.version = version;
    await expect(initializeTidb(url, database)).rejects.toThrow('仅支持');
    expect(ddlCalls()).toHaveLength(0); expect(mocks.spawn).not.toHaveBeenCalled(); expect(mocks.end).toHaveBeenCalledOnce();
  });
  it('拒绝不兼容的表名大小写设置', async () => {
    settings.tableCase = 0;
    await expect(initializeTidb(url, database)).rejects.toThrow('lower_case_table_names');
    expect(ddlCalls()).toHaveLength(0);
  });
  it('拒绝并发初始化，不执行 DDL', async () => {
    settings.acquired = 0;
    await expect(initializeTidb(url, database)).rejects.toThrow('并行');
    expect(ddlCalls()).toHaveLength(0); expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it.each(['Bill', '_prisma_migrations', 'another_app_view'])('已有对象 %s 即拒绝，包括重复执行和失败残留', async name => {
    settings.existing = [{ TABLE_NAME: name }];
    await expect(initializeTidb(url, database)).rejects.toThrow('已有表或视图');
    expect(ddlCalls()).toHaveLength(0); expect(mocks.spawn).not.toHaveBeenCalled(); expect(mocks.end).toHaveBeenCalledOnce();
  });
});

describe('执行、校验及失败关闭', () => {
  it('库名大小写别名共享初始化锁，空库检查不受元数据列排序规则影响', async () => {
    settings.existing = [{ TABLE_NAME: 'existing' }];
    await expect(initializeTidb(url, database)).rejects.toThrow('已有表或视图');
    const first = mocks.query.mock.calls.find(([sql]) => sql.includes('GET_LOCK'))![1][0];
    mocks.query.mockClear();
    await expect(initializeTidb(url.replace(database, database.toUpperCase()), database.toUpperCase())).rejects.toThrow('已有表或视图');
    const second = mocks.query.mock.calls.find(([sql]) => sql.includes('GET_LOCK'))![1][0];
    expect(first).toBe(second);
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes('LOWER(TABLE_SCHEMA) = LOWER(?)'))).toBe(true);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it('放行已文档化的证书、身份、密码和连接参数，不误拒推荐配置', async () => {
    const folder = fixture();
    const ca = path.join(folder, 'ca.pem');
    const identity = path.join(folder, 'client.p12');
    fs.writeFileSync(ca, 'synthetic-public-ca'); fs.writeFileSync(identity, 'synthetic-client-identity');
    const parameters = new URLSearchParams({ sslcert: ca, sslidentity: identity, sslpassword: 'synthetic-passphrase', connection_limit: '2', allowPublicKeyRetrieval: 'false' });
    await initializeTidb(url + '&' + parameters, database);
    expect(mocks.spawn).toHaveBeenCalledTimes(35);
    expect(mocks.connect.mock.calls[0][0]).toMatchObject({ connectionLimit: 2, allowPublicKeyRetrieval: false,
      ssl: { rejectUnauthorized: true, ca: Buffer.from('synthetic-public-ca'), pfx: Buffer.from('synthetic-client-identity'), passphrase: 'synthetic-passphrase' } });
  });
  it('Prisma 子进程始终显式启用 strict TLS，即使输入只有 ssl=true', async () => {
    await initializeTidb(url.replace('&sslaccept=strict', ''), database);
    expect(new URL(mocks.spawn.mock.calls[0][2].env.DATABASE_URL).searchParams.get('sslaccept')).toBe('strict');
  });
  it('严格顺序执行已验证 SQL，再登记原校验和，最后做 live schema diff', async () => {
    await initializeTidb(url, database);
    const plan = loadTidbInitializationPlan();
    expect(executedSql).toEqual(plan.map(migration => migration.sql));
    expect(ddlCalls()).toHaveLength(0);
    expect(mocks.spawn).toHaveBeenCalledTimes(35);
    for (let index = 0; index < 17; index++) {
      expect(mocks.spawn.mock.calls[index * 2][1]).toContain('execute');
      expect(mocks.spawn.mock.calls[index * 2 + 1][1].slice(-4)).toEqual(['migrate', 'resolve', '--applied', plan[index].name]);
      expect(mocks.spawn.mock.calls[index * 2 + 1][2].env).toMatchObject({ DATABASE_URL: url, CHECKPOINT_DISABLE: '1' });
    }
    expect(mocks.spawn.mock.calls[34][1]).toContain('--exit-code');
    expect(fs.existsSync(mocks.spawn.mock.calls[0][1].at(-1))).toBe(false);
    expect(mocks.connect.mock.calls[0][0]).toMatchObject({ ssl: { rejectUnauthorized: true }, database, socketTimeout: 0 });
    expect(mocks.spawn.mock.calls[0][1].at(-1)).toContain('cba-tidb-init-');
    expect(mocks.spawn.mock.calls.every(([, args]) => !args.join(' ').includes('must-not-be-logged'))).toBe(true);
    expect(mocks.connect.mock.calls[0][0]).not.toHaveProperty('multipleStatements');
    expect(mocks.end).toHaveBeenCalledOnce();
  });
  it('DDL 失败立即停止，不登记未完成迁移、不自动删库/重试，也不输出连接详情', async () => {
    mocks.spawn.mockReturnValueOnce({ status: 1, stderr: url, stdout: url });
    await expect(initializeTidb(url, database)).rejects.toThrow('Prisma 在 0001_init');
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.spawn.mock.calls[0][1]).toContain('execute');
    expect(fs.existsSync(mocks.spawn.mock.calls[0][1].at(-1))).toBe(false);
    expect(mocks.end).toHaveBeenCalledOnce();
    expect(mocks.query.mock.calls.every(([sql]) => !String(sql).includes('DROP DATABASE'))).toBe(true);
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('must-not-be-logged');
  });
  it('Prisma 失败不输出原始 stderr，也不继续下个迁移', async () => {
    mocks.spawn.mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 1, stderr: url, stdout: url });
    await expect(initializeTidb(url, database)).rejects.toThrow('Prisma 在 0001_init');
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
    expect(mocks.spawn.mock.calls[1][1]).toContain('resolve');
  });
  it('历史校验和或失败状态不对即停止，不把全量执行当成成功', async () => {
    const original = mocks.query.getMockImplementation()!;
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('SELECT migration_name')) return [{ migration_name: '0001_init', checksum: 'wrong', finished_at: null }];
      return original(sql);
    });
    await expect(initializeTidb(url, database)).rejects.toThrow('迁移历史');
    expect(mocks.spawn).toHaveBeenCalledTimes(34);
  });
  it('临时 SQL 清理失败会警告，但不会覆盖原始迁移失败或泄露错误详情', async () => {
    mocks.spawn.mockReturnValueOnce({ status: 1 });
    vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => { throw new Error(url); });
    await expect(initializeTidb(url, database)).rejects.toThrow('Prisma 在 0001_init');
    temporary.push(path.dirname(mocks.spawn.mock.calls[0][1].at(-1)));
    expect(console.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('must-not-be-logged');
    expect(mocks.end).toHaveBeenCalledOnce();
  });
  it('关闭损坏连接失败不会覆盖原始迁移失败', async () => {
    mocks.spawn.mockReturnValueOnce({ status: 1 });
    mocks.end.mockRejectedValueOnce(new Error(url));
    await expect(initializeTidb(url, database)).rejects.toThrow('Prisma 在 0001_init');
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });
  it('结构漂移必须失败，不宣称初始化成功', async () => {
    mocks.spawn.mockImplementation((_node, args: string[]) => ({ status: args.includes('diff') ? 2 : 0, stderr: url }));
    await expect(initializeTidb(url, database)).rejects.toThrow('最终结构与历史校验');
    expect(vi.mocked(console.log).mock.calls.some(([line]) => String(line).includes('初始化通过'))).toBe(false);
    expect(mocks.end).toHaveBeenCalledOnce();
  });
});
