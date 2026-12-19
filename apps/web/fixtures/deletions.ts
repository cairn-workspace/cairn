import type { ScheduleRecord } from '../src/types/records.js';

export function withoutClosed<T extends { id: string }>(todos: T[]): T[] {
  return todos;
}

export function withCreatedSchedules(schedules: ScheduleRecord[]): ScheduleRecord[] {
  return schedules;
}
