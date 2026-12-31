import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
    root: import.meta.dirname,
    plugins: [react(), tailwindcss()],
    build: { license: { fileName: "licenses.txt" } },
    server: {
        host: "127.0.0.1",
        port: 5174,
        strictPort: true,
        proxy: {
            "/api": {
                target: `http://127.0.0.1:${process.env.PORT ?? 3080}`,
                changeOrigin: false,
            },
        },
    },
});
