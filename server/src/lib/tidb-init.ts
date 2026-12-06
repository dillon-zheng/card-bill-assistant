import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import mariadb, { type Connection } from 'mariadb';
import { parseMysqlUrl } from './database-url';

const serverDirectory = fileURLToPath(new URL('../../', import.meta.url));
// Only this audited migration snapshot is supported. Review the initializer when migrations change.
const snapshot = [
  ['0001_init', '5e8c882f94df687278cf79a61ad9a9266a70cee1afc6eb8b8a13e4c8d2a5f419'],
  ['20260821122601_bill_details_meta', '4ab4bb1a8ca0744208faa14cec791906be21b23c9d71633949c13063c100512c'],
  ['20260821141937_bill_source_card_fee_multicard', 'b62b06b9828bfde9f79c78776be52d1e1417dd373e3902ca71c9f84dded5e5d4'],
  ['20260821183906_card_nickname', '13cbbfdff332287890356a53a9ad9b2543dd793c5e18f8f458752ce3f6c94e3e'],
  ['20260821203602_add_bill_paid_amount', 'ce090a13cafe737d3ab243e7d67510b73f355fda8bb4debe418c5f40b3f050ff'],
  ['20260822073021_card_primary_flags', '8ab6f3fe43d29fef7a3ba335fd1f8146a77119cf3352a7dba1c9be461457d852'],
  ['20260824004200_card_priority_display_hidden', '83870822ef43b02b4133c22f481fc4b6a9ebdd6338abf0cdcefdf63d2e90a061'],
  ['20260824153000_add_notification_channels', 'a667fd50e7dd5ae7f5ac23037ecc5b25190f1fb4c361bf0d01d6e01d28dd83ec'],
  ['20260824154500_remove_bark_notifylog_default', 'b6571677b015e0fe6fc36c30a8ff791e120883f18536ff9d6936e306976a3e0d'],
  ['20260825120000_expand_custom_reminders', 'e9b025a830beae095422ed32221347be21955d25f376c71bfcb40c56ce2a8a55'],
  ['20260825143000_add_bill_transactions_and_currency_bills', 'd17ac913a56ffc0d0c32c40ef2b6c5e7b1a6a288389432f8ad58e609e7f9df20'],
  ['20260825230000_add_current_cycle_daily_transactions', 'f7ae2ec8203ba01ec20264d3f120c0ccaa5f6758f854ce29d01cd3305ce07cad'],
  ['20260831120000_card_business_relationships_upgrade_tasks', '6fce430d4d2657c35af6e9b2e125f32ef1c32b2023aaedec7bfb5fc783e11baa'],
  ['20260901100000_general_upgrade_framework', 'c5be20379c16cd391018aee9657e8732baae8492c34b99bc7d7da9ce0b059fc8'],
  ['20260906180000_notification_channel_instances', 'bd40ae3442b99faa4d464a1b06073d91ae89a15dfb3e59e71f73a8653c417ff0'],
  ['20260909000000_statement_shared_transactions', '01e737e256bcb1a4de8275aaee61c7b1e03b0b84b8a1fa60cee10c9d12d903fd'],
  ['20260912091837_add_card_color_palette', '53d1429020a8f9f2a693661da88179909f5714050e4094878cfba27e892eca6d'],
] as const;

export class TidbInitializationError extends Error {}

export function loadTidbInitializationPlan(directory = path.join(serverDirectory, 'prisma/migrations')) {
  const names = fs.readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  if (JSON.stringify(names) !== JSON.stringify(snapshot.map(([name]) => name))) {
    throw new TidbInitializationError('迁移列表不属于已验证快照，拒绝初始化；请先审查更新 TiDB 初始化命令。');
  }
  return snapshot.map(([name, checksum]) => {
    const original = fs.readFileSync(path.join(directory, name, 'migration.sql'), 'utf8');
    if (createHash('sha256').update(original).digest('hex') !== checksum) {
      throw new TidbInitializationError(`历史迁移校验和不匹配：${name}；未执行任何 DDL。`);
    }
    let sql = original;
    if (name === '20260825230000_add_current_cycle_daily_transactions') {
      sql = sql.replace('  ADD COLUMN `bankName` VARCHAR(64) NULL AFTER `billId`,\n',
        '  ADD COLUMN `bankName` VARCHAR(64) NULL AFTER `billId`;\n\nALTER TABLE `BillTransaction`\n');
    } else if (name === '20260831120000_card_business_relationships_upgrade_tasks') {
      sql = sql.replace('    ADD COLUMN `businessRelationDate` DATETIME(3) NULL,\n',
        '    ADD COLUMN `businessRelationDate` DATETIME(3) NULL;\n\nALTER TABLE `Card`\n');
    } else if (name === '20260901100000_general_upgrade_framework') {
      sql = sql.replace('ALTER TABLE `UpgradeTaskItem`\n    DROP INDEX `UpgradeTaskItem_taskId_accountId_uid_key`,\n',
        'ALTER TABLE `UpgradeTaskItem` DROP INDEX `UpgradeTaskItem_taskId_accountId_uid_key`;\n\nALTER TABLE `UpgradeTaskItem`\n');
      sql = sql.replace('    DROP COLUMN `parserId`,\n',
        '    DROP COLUMN `parserId`;\n\nALTER TABLE `UpgradeTaskItem`\n');
    } else if (name === '20260906180000_notification_channel_instances') {
      sql = sql.replace('    ADD COLUMN `deliveryKey` VARCHAR(191) NULL,\n',
        '    ADD COLUMN `deliveryKey` VARCHAR(191) NULL;\n\nALTER TABLE `NotificationChannel`\n');
      sql = sql.replace('    DROP INDEX `NotificationChannel_type_key`,\n',
        '    DROP INDEX `NotificationChannel_type_key`;\n\nALTER TABLE `NotificationChannel`\n');
    }
    return { name, checksum, sql };
  });
}

/** Explicit, one-time bootstrap; no fallback to the application's DATABASE_URL and no database creation/deletion. */
export async function initializeTidb(url: string | undefined, confirmedDatabase: string | undefined) {
  if (!url || !confirmedDatabase) throw new TidbInitializationError('必须单独提供 TIDB_INIT_URL 和 TIDB_INIT_DATABASE；不使用 DATABASE_URL。');
  let options: ReturnType<typeof parseMysqlUrl>;
  try { options = parseMysqlUrl(url); }
  catch { throw new TidbInitializationError('TIDB_INIT_URL 格式或 TLS 配置无效；请检查 URL 编码、TLS 参数及证书挂载。'); }
  if (!/^[A-Za-z0-9_]{1,64}$/.test(confirmedDatabase) || options.database !== confirmedDatabase ||
      ['mysql', 'sys', 'information_schema', 'performance_schema', 'metrics_schema'].includes(confirmedDatabase.toLowerCase())) {
    throw new TidbInitializationError('TIDB_INIT_DATABASE 必须明确匹配连接串中的独立业务库，且不能是系统库。');
  }
  if (!options.ssl || options.ssl.rejectUnauthorized !== true) throw new TidbInitializationError('TiDB 初始化必须启用严格 TLS 证书校验。');
  const prismaUrl = new URL(url);
  const allowedParameters = new Set(['ssl', 'sslaccept', 'sslcert', 'sslidentity', 'sslpassword', 'connection_limit', 'allowPublicKeyRetrieval']);
  if ([...prismaUrl.searchParams.keys()].some(key => !allowedParameters.has(key))) {
    throw new TidbInitializationError('TIDB_INIT_URL 包含初始化不支持的参数；拒绝让连接器与 Prisma 选择不同目标。');
  }
  if ([...prismaUrl.searchParams.keys()].some(key => prismaUrl.searchParams.getAll(key).length !== 1)) {
    throw new TidbInitializationError('TIDB_INIT_URL 参数不能重复，避免连接器与 Prisma 对配置产生歧义。');
  }
  prismaUrl.searchParams.set('sslaccept', 'strict');
  let plan: ReturnType<typeof loadTidbInitializationPlan>;
  try { plan = loadTidbInitializationPlan(); }
  catch (error) {
    if (error instanceof TidbInitializationError) throw error;
    throw new TidbInitializationError('无法读取已验证迁移快照；未连接数据库。');
  }
  let stage = '连接与空库检查';
  let connection: Connection | undefined;
  let temporaryDirectory: string | undefined;
  try {
    connection = await mariadb.createConnection({ ...options, connectTimeout: 10000, socketTimeout: 0 });
    const [server] = await connection.query('SELECT VERSION() AS version, @@lower_case_table_names AS tableCase');
    if (!/TiDB-v8\.5\.3(?:-|$)/.test(String(server.version)) || Number(server.tableCase) !== 2) {
      throw new TidbInitializationError('此命令仅支持已验证的 TiDB v8.5.3、lower_case_table_names=2；拒绝其他数据库/版本。');
    }
    // Separate from Prisma's advisory lock, which each resolve subprocess must acquire itself.
    const lock = 'cba-tidb-init:' + createHash('sha256').update(confirmedDatabase.toLowerCase()).digest('hex').slice(0, 32);
    const [locked] = await connection.query('SELECT GET_LOCK(?, 0) AS acquired', [lock]);
    if (Number(locked.acquired) !== 1) throw new TidbInitializationError('另一个初始化任务正在使用此库；拒绝并行执行。');
    const objects = await connection.query('SELECT TABLE_NAME FROM information_schema.TABLES WHERE LOWER(TABLE_SCHEMA) = LOWER(?) LIMIT 1', [confirmedDatabase]);
    if (objects.length) throw new TidbInitializationError('目标库已有表或视图，拒绝初始化；不会修改、清空或重试。');
    const env = { ...process.env, DATABASE_URL: prismaUrl.toString(), CHECKPOINT_DISABLE: '1' };
    const prisma = (args: string[]) => {
      const result = spawnSync(process.execPath, [path.join(serverDirectory, 'node_modules/prisma/build/index.js'), ...args],
        { cwd: serverDirectory, env, encoding: 'utf8', timeout: 120000, maxBuffer: 2 * 1024 * 1024 });
      // Prisma/driver output can contain connection details; never print it or credentials on errors.
      if (result.status !== 0) throw new TidbInitializationError(`Prisma 在 ${stage} 阶段失败；请保留现场，不要直接启动应用或重跑。`);
    };
    temporaryDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'cba-tidb-init-'));
    const sqlFile = path.join(temporaryDirectory, 'migration.sql');
    for (const migration of plan) {
      stage = migration.name;
      // Keep the lock-owning session alive while Prisma executes SQL on its own connection.
      await connection.query('SELECT 1');
      fs.writeFileSync(sqlFile, migration.sql);
      prisma(['db', 'execute', '--file', sqlFile]);
      // Record the immutable original checksum only after the equivalent DDL has actually succeeded.
      prisma(['migrate', 'resolve', '--applied', migration.name]);
      console.log(`[tidb-init] 完成 ${migration.name}`);
    }
    stage = '最终结构与历史校验';
    const history = await connection.query('SELECT migration_name, checksum, finished_at, rolled_back_at FROM `_prisma_migrations`');
    if (history.length !== plan.length || plan.some(migration => !history.some((row: Record<string, unknown>) =>
      row.migration_name === migration.name && row.checksum === migration.checksum && row.finished_at != null && row.rolled_back_at == null))) {
      throw new TidbInitializationError('迁移历史与原始校验和不一致；请保留现场，不要启动应用。');
    }
    prisma(['migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code']);
    console.log('[tidb-init] 初始化通过：17 个原始校验和匹配，数据库结构无差异。');
  } catch (error) {
    if (error instanceof TidbInitializationError) throw error;
    const code = error && typeof error === 'object' && 'code' in error && /^[A-Z0-9_]+$/.test(String(error.code)) ? String(error.code) : 'UNKNOWN';
    throw new TidbInitializationError(`初始化在 ${stage} 阶段停止（${code}）；可能已执行部分 DDL，不会自动清库或重试。请保留现场。`);
  } finally {
    try {
      if (temporaryDirectory) {
        try { fs.rmSync(temporaryDirectory, { recursive: true, force: true }); }
        catch { console.warn('[tidb-init] 仅含结构定义的临时 SQL 未能清理，请检查系统临时目录。'); }
      }
    } finally {
      // Closing the session releases the lock; a broken socket must not replace the original failure.
      if (connection) {
        try { await connection.end(); }
        catch { connection.destroy(); }
      }
    }
  }
}
