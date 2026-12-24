import type { ComponentType } from 'react';

export const Aurora: ComponentType<{
  name?: string;
  slot?: number;
  playing: boolean;
  loading: boolean;
  pattern?: 'arc';
}>;
