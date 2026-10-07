/** Current pool ownership gates new work; durable command ownership gates recovery. */
export interface WorkflowOperatorScope {
  poolIds(): Promise<readonly string[]>;
  ownsCommand(commandId: string, kind: 'batch' | 'request-cancellation', poolId: string): Promise<boolean>;
}
