import { buildApp } from "./app.js";
import { env }  from "./config/env.js";

async function main() {
    const app = await buildApp();
    
    // graceful shutdown when processes stop
    let shuttingDown = false;
    const shutdown = (signal: string) => {
        if (shuttingDown) return;
        shuttingDown = true;
        app.log.info(`${signal} received, shutting down`);
        void app.close().then(
            () => process.exit(0),
            () => {
                app.log.error("web server shutdown failed");
                process.exit(1);
            },
        );
    };
    process.on("SIGINT", () => shutdown("SIGINT"));
    process.on("SIGTERM", () => shutdown("SIGTERM"));

    await app.listen({ port: env.PORT, host: env.HOST });
}

// Avoid dumping dependency errors containing database or Redis configuration.
void main().catch(() => {
    console.error("web server startup failed");
    process.exit(1);
});
