import { z } from 'zod';
import { TOOL_NAMES } from '../protocol/tool-names.js';
import { chatChartSchema } from './chat-chart.js';
import { diffGlanceSchema } from './diff-glance.js';

export const SHOW_DIFF_TOOL = TOOL_NAMES.showDiff;
export const SHOW_CHART_TOOL = TOOL_NAMES.showChart;

export const chatBlockSchema = z.discriminatedUnion('block', [
  z.object({ block: z.literal('diff'), glance: diffGlanceSchema, fallbackMarkdown: z.string() }),
  z.object({ block: z.literal('chart'), chart: chatChartSchema, fallbackMarkdown: z.string() }),
]);
export type ChatBlockResult = z.infer<typeof chatBlockSchema>;
