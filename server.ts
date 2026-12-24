import { startServer } from './server/index';

startServer().catch((err) => {
  console.error('Failed to start Nexus WLO server:', err);
  process.exit(1);
});
