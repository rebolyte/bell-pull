import type { Container, Plugin } from "../types/index.ts";
import { appleHealthPlugin } from "./apple-health/index.tsx";
import { googleCalendarPlugin } from "./google-calendar/index.ts";
import { letterboxdPlugin } from "./letterboxd/index.ts";
import { openweatherPlugin } from "./openweather/index.ts";
import { retrospectivePlugin } from "./retrospective/index.ts";
import { telegramPlugin } from "./telegram/index.ts";
import { ticktickPlugin } from "./ticktick/index.tsx";

export const plugins: Plugin<any, Container>[] = [
  telegramPlugin,
  letterboxdPlugin,
  googleCalendarPlugin,
  openweatherPlugin,
  appleHealthPlugin,
  ticktickPlugin,
  retrospectivePlugin,
];
