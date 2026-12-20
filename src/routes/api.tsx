import { Hono } from "hono";
import type { HonoEnv } from "../types/index.ts";

export const makeApiRoutes = () => {
  const api = new Hono<HonoEnv>();

  // Store chat message
  api.post("/messages", async (c) => {
    const body = await c.req.json();
    // const { chatId, senderId, senderName, message, isBot } = body;

    const container = c.get("container");

    // Call the domain method
    // Note: We await the result of match() because the handlers might be async or return promises
    return container.messages.storeChatMessage(body).match(
      (result) => c.json({ success: true, result }),
      (error) => {
        console.error("Failed to store message:", error);
        return c.json({ success: false, error: JSON.parse(error.message) }, 500);
      },
    );
  });

  return api;
};
