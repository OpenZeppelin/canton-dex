/**
 * Current pool ownership authorizes new work. Recovery uses the stored command's actor when an
 * operator context exists for it; otherwise it uses current pool ownership.
 */
export interface WorkflowOperatorScope {
  poolIds(): Promise<readonly string[]>;
  ownsCommand(commandId: string, kind: 'batch' | 'request-cancellation', poolId: string): Promise<boolean>;
}
