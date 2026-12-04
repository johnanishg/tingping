import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // @tingping/web is linked from the monorepo; make sure it uses this app's single copy of React.
  resolve: { dedupe: ['react', 'react-dom'] },
  server: { port: 5173, strictPort: true },
});
