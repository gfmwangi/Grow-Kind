const path = require("node:path");
const { defineConfig } = require("vitest/config");

module.exports = defineConfig({
  root: path.resolve(__dirname, "frontend"),
  build: {
    outDir: "dist",
    emptyOutDir: true
  },
  server: {
    proxy: {
      "/api": "http://localhost:3000"
    }
  },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.jsx"],
    setupFiles: ["./vitest.setup.js"],
    clearMocks: true
  }
});
