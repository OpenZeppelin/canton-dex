import { Button, Input, Label } from '@openzeppelin/ui-components';
import { ChevronDown, RotateCw, Search } from 'lucide-react';
import { useId, useState } from 'react';

/** Searches a request list for the text that the user submits, with a search icon in the field. */
export function RequestSearchForm({
  onSearch,
  pending = false,
  label,
  searchLabel,
  placeholder,
  maxLength,
}: {
  onSearch: (text: string) => void;
  /** Disables the search while the list reads. */
  pending?: boolean;
  /** Names the search landmark. */
  label: string;
  searchLabel: string;
  placeholder: string;
  maxLength: number | undefined;
}) {
  const searchId = useId();
  const [searchInput, setSearchInput] = useState('');
  return (
    <form
      role="search"
      aria-label={label}
      className="request-table-search"
      onSubmit={(event) => {
        event.preventDefault();
        onSearch(searchInput);
      }}
    >
      <Label className="sr-only" htmlFor={searchId}>
        {searchLabel}
      </Label>
      <span className="pool-search">
        <Search aria-hidden="true" />
        <Input
          id={searchId}
          type="search"
          placeholder={placeholder}
          maxLength={maxLength}
          value={searchInput}
          onChange={(event) => {
            setSearchInput(event.target.value);
          }}
        />
      </span>
      <Button type="submit" disabled={pending}>
        Search
      </Button>
    </form>
  );
}

/** Reads a request list again under its current search. */
export function RefreshButton({ onRefresh, pending = false }: { onRefresh: () => void; pending?: boolean }) {
  return (
    <Button type="button" variant="outline" disabled={pending} onClick={onRefresh}>
      <RotateCw aria-hidden="true" />
      Refresh
    </Button>
  );
}

/** Reads the next page of a request list. */
export function LoadMoreButton({ onLoadMore, pending }: { onLoadMore: () => void; pending: boolean }) {
  return (
    <Button type="button" variant="ghost" disabled={pending} onClick={onLoadMore}>
      Load more
      <ChevronDown aria-hidden="true" />
    </Button>
  );
}
