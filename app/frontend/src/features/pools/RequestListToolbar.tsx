import { Button, Input, Label } from '@openzeppelin/ui-components';
import { useId, useState } from 'react';
import type { useRequestPages } from './useRequestPages';

type Pages = ReturnType<typeof useRequestPages>;

/** Searches a request list and reads its first page again. */
export function RequestListToolbar({
  pages,
  label,
  searchLabel,
  placeholder,
  maxLength,
}: {
  pages: Pick<Pages, 'pending' | 'searchFor' | 'refresh'>;
  /** Names the search landmark. */
  label: string;
  searchLabel: string;
  placeholder: string;
  maxLength: number | undefined;
}) {
  const searchId = useId();
  const [searchInput, setSearchInput] = useState('');
  return (
    <div className="flex w-full flex-wrap gap-2 sm:w-auto">
      <form
        role="search"
        aria-label={label}
        className="flex min-w-0 flex-1 gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void pages.searchFor(searchInput);
        }}
      >
        <Label className="sr-only" htmlFor={searchId}>
          {searchLabel}
        </Label>
        <Input
          id={searchId}
          type="search"
          placeholder={placeholder}
          className="h-9 w-full min-w-0 text-sm sm:w-56"
          maxLength={maxLength}
          value={searchInput}
          onChange={(event) => {
            setSearchInput(event.target.value);
          }}
        />
        <Button type="submit" variant="secondary" disabled={pages.pending}>
          Search
        </Button>
      </form>
      <Button type="button" variant="outline" disabled={pages.pending} onClick={() => void pages.refresh()}>
        Refresh
      </Button>
    </div>
  );
}

/** Reads the next page of a request list, while it has one. */
export function LoadMoreButton({
  pages,
  className,
}: {
  pages: Pick<Pages, 'pending' | 'results' | 'loadMore'>;
  className?: string;
}) {
  if (!pages.results?.nextCursor) return null;
  return (
    <Button
      type="button"
      variant="secondary"
      className={className}
      disabled={pages.pending}
      onClick={() => void pages.loadMore()}
    >
      Load more
    </Button>
  );
}
