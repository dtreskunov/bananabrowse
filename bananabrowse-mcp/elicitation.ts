import type { ElicitRequestFormParams, ElicitResult } from '@modelcontextprotocol/sdk/types.js';
import { Fault, requireValue } from './errors.js';

export type Elicit = (
  request: ElicitRequestFormParams,
  options: { deadline: number; signal?: AbortSignal },
) => Promise<ElicitResult>;

export async function ask(
  elicit: Elicit,
  message: string,
  deadline: number,
  signal?: AbortSignal,
  cleanup = false,
): Promise<boolean> {
  requireValue(!signal?.aborted, 'COMMAND_CANCELLED');
  const result = await elicit(
    {
      mode: 'form',
      message,
      requestedSchema: {
        type: 'object',
        properties: cleanup
          ? {
              close_on_completion: {
                type: 'boolean',
                title: 'Close tabs created for this session when the task finishes',
                description: 'Unsaved work is lost. User-added, pinned or moved-out tabs stay open.',
                default: true,
              },
            }
          : {},
        required: cleanup ? ['close_on_completion'] : [],
      },
    },
    { deadline, signal },
  );
  requireValue(!signal?.aborted, 'COMMAND_CANCELLED');
  if (result.action === 'decline') throw new Fault('ACTION_DECLINED');
  if (result.action === 'cancel') throw new Fault('ACTION_CANCELLED');
  requireValue(result.action === 'accept', 'INVALID_ELICITATION_RESPONSE');
  const content = result.content ?? {};
  requireValue(typeof content === 'object' && !Array.isArray(content), 'INVALID_ELICITATION_RESPONSE');
  requireValue(
    Object.keys(content).every((key) => cleanup && key === 'close_on_completion') &&
      (!cleanup || typeof content.close_on_completion === 'boolean'),
    'INVALID_ELICITATION_RESPONSE',
  );
  return cleanup && content.close_on_completion === true;
}
