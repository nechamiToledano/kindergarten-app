import type { FeedbackItem } from '@kga/contracts';
import type { FeedbackClient } from '@kga/ui';
import { api } from './client';

/** Client feedback during development — open to every signed-in role. */
export const feedbackClient: FeedbackClient = {
  enabled: () => api<{ enabled: boolean }>('/feedback/enabled'),
  submit: (form) =>
    api<FeedbackItem>('/feedback', { method: 'POST', body: form }),
  mine: () => api<FeedbackItem[]>('/feedback/mine'),
  reply: (id, text) =>
    api<FeedbackItem>(`/feedback/${id}/reply`, { method: 'POST', json: { text } }),
};
