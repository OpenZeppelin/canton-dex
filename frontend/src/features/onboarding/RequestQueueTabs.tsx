import { Tabs, TabsList, TabsTrigger } from '@openzeppelin/ui-components';

const REQUEST_VIEWS = [
  { value: 'all', label: 'All requests' },
  { value: 'pending', label: 'Awaiting review' },
  { value: 'history', label: 'History' },
] as const;

export type RequestQueueView = (typeof REQUEST_VIEWS)[number]['value'];

export const REQUEST_QUEUE_EMPTY_TITLES: Record<RequestQueueView, string> = {
  all: 'No active requests',
  pending: 'No requests awaiting review',
  history: 'No request history yet',
};

export function RequestQueueTabs({
  value,
  onChange,
}: {
  value: RequestQueueView;
  onChange: (value: RequestQueueView) => void;
}) {
  return (
    <Tabs className="w-auto" value={value} onValueChange={(next) => onChange(next as RequestQueueView)}>
      <TabsList>
        {REQUEST_VIEWS.map((view) => (
          <TabsTrigger key={view.value} value={view.value}>
            {view.label}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}
