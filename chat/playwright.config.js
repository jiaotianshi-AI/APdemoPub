// 运行（在仓库根目录）：npx playwright test -c chat/playwright.config.js
const { defineConfig, devices } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PORT = 8775, MOCK_PORT = 8776;
const DATA = path.join(os.tmpdir(), 'chat-e2e');
const chromiumPath = fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined;

module.exports = defineConfig({
  testDir: 'tests',
  testMatch: '*.spec.js',
  outputDir: path.join(os.tmpdir(), 'chat-e2e-results'),
  workers: 1, // 共用一份数据目录和“上次选择”
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: `http://localhost:${PORT}`,
    launchOptions: { executablePath: chromiumPath, args: ['--no-sandbox'] },
    trace: 'off'
  },
  webServer: [
    { command: 'node tests/mock-deepseek.js', url: `http://127.0.0.1:${MOCK_PORT}/__health`, env: { MOCK_PORT: String(MOCK_PORT) } },
    {
      command: `sh -c 'rm -rf "${DATA}" && exec node server/index.js'`,
      url: `http://localhost:${PORT}/chat/login`,
      env: {
        PORT: String(PORT), CHAT_DATA: DATA, CHAT_PASSWORD: 'test-password', CHAT_COOKIE_SECURE: '0',
        DEEPSEEK_API_KEY: 'test-key', DEEPSEEK_BASE: `http://127.0.0.1:${MOCK_PORT}`
      }
    }
  ]
});
