import { defineConfig } from 'vite';

export default defineConfig({
    root: import.meta.dirname,
    // The port in webview-lens.config.json: an error is better than another port nobody looks at.
    server: { port: 5173, strictPort: true },
});
