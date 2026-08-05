import { migrate, pool } from '../src/db.js';
import { generateDailyReport, localDateForTerminal } from '../src/reporting.js';

await migrate();
const terminalId = process.argv[2];
const dateArg = process.argv[3];
const terminals = terminalId
  ? [{ terminal_id: terminalId }]
  : (await pool.query('SELECT terminal_id FROM terminals')).rows;

for (const terminal of terminals) {
  const date = dateArg || await localDateForTerminal(terminal.terminal_id, -1);
  const result = await generateDailyReport(terminal.terminal_id, date, { includeRaw: true });
  console.log(result.finalPath);
}
await pool.end();
