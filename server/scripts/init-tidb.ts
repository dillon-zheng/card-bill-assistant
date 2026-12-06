import 'dotenv/config';
import { initializeTidb, TidbInitializationError } from '../src/lib/tidb-init';

try {
  await initializeTidb(process.env.TIDB_INIT_URL, process.env.TIDB_INIT_DATABASE);
} catch (error) {
  console.error(error instanceof TidbInitializationError ? error.message : 'TiDB 初始化失败；连接详情已隐藏，请保留现场。');
  process.exitCode = 1;
}
