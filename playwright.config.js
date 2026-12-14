import fs from 'node:fs';
import { defineConfig, chromium } from '@playwright/test';

const hasBundledChromium = (() => {
  try {
    return fs.existsSync(chromium.executablePath());
  } catch {
    return false;
  }
})();

export default defineConfig({
  testDir: './tests',
  testMatch: 'nav.spec.js',
  timeout: 60000,
  use: {
    baseURL: 'http://127.0.0.1:4173',
    headless: true,
    ...(hasBundledChromium ? {} : { channel: 'chrome' })
  },
  webServer: {
    command:
      'npm run build && rm -f /tmp/cnu-free-e2e-db.json && LOCAL_DB_FILE=/tmp/cnu-free-e2e-db.json SEED_DEMO_ROSTER=false PORT=4173 node server.js',
    url: 'http://127.0.0.1:4173/api/health',
    reuseExistingServer: false,
    timeout: 90000
  }
});
