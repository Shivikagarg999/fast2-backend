const cron = require('node-cron');
const { runWeeklySettlement } = require('./settlementService');

let started = false;

// Every Monday 10:00 IST: close last week and email the admins. Also runs
// once on start-up so a week isn't missed if the server was down on Monday
// (already-settled weeks are skipped, so this never duplicates).
const startSettlementScheduler = () => {
  if (started) return;
  started = true;
  const run = () => runWeeklySettlement().catch((error) => console.error('Weekly settlement failed:', error.message));
  cron.schedule('0 10 * * 1', run, { timezone: 'Asia/Kolkata' });
  setTimeout(run, 60 * 1000);
  console.log('💸 Weekly settlement scheduler started (Mondays 10:00 IST)');
};

module.exports = { startSettlementScheduler };
