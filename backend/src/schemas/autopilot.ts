import { z } from "zod";
import { uuidSchema } from "./common";

export const autopilotMonitorBodySchema = z.object({
  userId: uuidSchema("userId").optional(),
});

export type AutopilotMonitorBody = z.infer<typeof autopilotMonitorBodySchema>;
