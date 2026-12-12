import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { findWidgetRepository, loadWidgetData } from "../services/widget-data.js";
import { renderWidget } from "../services/svg-renderer.js";

// follow GH repo and username patterns
const OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

const paramsSchema = z.object({
    owner: z.string().regex(OWNER_PATTERN),
    repo: z
        .string()
        .regex(REPO_PATTERN)
        .refine((r) => r !== "." && r !== "..")
});

// anything else is rejected
const querySchema = z.object({
    theme: z.enum(["dark", "light"]).default("dark")
});

const widgetRoutes: FastifyPluginAsync = async (app) => {
    // shape of request.params for this route
    app.get<{ Params: { owner: string; repo: string } }>(
        "/widget/:owner/:repo",
        async (request, reply) => {
            // strip optional .svg
            const rawRepo = request.params.repo.replace(/\.svg$/i, "");

            // validate params and queries once
            const params = paramsSchema.safeParse({ owner: request.params.owner, repo: rawRepo });
            const query = querySchema.safeParse(request.query);

            if (!params.success || !query.success) {
                return reply.status(400).send({ error: "Invalid owner, repo, or theme" });
            }

            const { owner, repo } = params.data;
            const found = await findWidgetRepository(app.db, owner, repo);
            if (!found?.widget_enabled) {
                return reply.status(404).send({ error: "Repository not tracked by Spoon" });
            }
            // An owner/name can be reused by a new repository. Keep caches isolated by internal ID.
            const key = `widget:${found.id}:${query.data.theme}`;

            const svg = await app.widgetServices.cache.get(key, async () => {
                // The full stats and avatars are only needed when rendering.
                const data = await loadWidgetData(app.db, found);
                const avatars = await app.widgetServices.avatars.getMany(data.topForkers.map((f) => f.login));
                return renderWidget(data, query.data.theme, avatars);
            }, found.widget_revision);

            return reply
                .type("image/svg+xml; charset=utf-8") // makes GH & browsers treat it as an image
                .header("Cache-control", "public, max-age=300, s-maxage=1800") // caching to prevent from heavy Traffic
                .header("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:") // forbid scripts and external loads, embedds font as data
                .header("X-Content-Type-Options", "nosniff")  // stops browser from guessing a different type
                .send(svg);
        }
    );
};

export default widgetRoutes;
