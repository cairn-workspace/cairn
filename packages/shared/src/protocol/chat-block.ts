import { z } from 'zod';
import { diffGlanceSchema } from '../tools/diff-glance.js';
import { chatChartSchema } from './chat-chart.js';
import { TOOL_NAMES } from './tool-names.js';

export const SHOW_DIFF_TOOL = TOOL_NAMES.showDiff;
export const SHOW_CHART_TOOL = TOOL_NAMES.showChart;

export const chatBlockSchema = z.discriminatedUnion('block', [
  z.object({ block: z.literal('diff'), glance: diffGlanceSchema, fallbackMarkdown: z.string() }),
  z.object({ block: z.literal('chart'), chart: chatChartSchema, fallbackMarkdown: z.string() }),
]);
export type ChatBlockResult = z.infer<typeof chatBlockSchema>;
