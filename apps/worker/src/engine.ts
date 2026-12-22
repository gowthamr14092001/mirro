import type { BoardObject, Diagram, Summary, Theme } from '@mirro/shared';

export interface Issue { objectId: string | null; severity: 'high' | 'medium' | 'low'; comment: string }

/** The four things the facilitator can do. Engines return data only; layout and writing happen elsewhere. */
export interface Engine {
  name: string;
  cluster(notes: BoardObject[]): Promise<Theme[]>;
  diagram(prompt: string): Promise<Diagram>;
  summary(objects: BoardObject[]): Promise<Summary>;
  critique(objects: BoardObject[]): Promise<Issue[]>;
}

/** Something the person has to change; retrying will not help. */
export class JobError extends Error {}
