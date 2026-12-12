import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const gateway = process.env.GATEWAY_URL ?? 'http://localhost:8080';

export default defineConfig({
  base: '/dashboard/',
  plugins: [react()],
  server: {
    port: 5173,
    // In dev, everything the dashboard calls lives on the gateway.
    proxy: Object.fromEntries(['/admin', '/api', '/auth', '/readyz', '/metrics'].map((p) => [p, gateway])),
  },
});
