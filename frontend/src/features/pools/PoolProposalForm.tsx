import { Banner, Button, LoadingButton, TextField } from '@openzeppelin/ui-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { useDexClient } from '../../app/runtime';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import type { PoolProposalRecord, RegisteredInstrument } from '../../lib/api/types';
import { errorCode } from '../../lib/api/types';
import { formatFeeBps } from '../../lib/labels';
import { Mono } from '../../ui/Mono';
import { TextLink } from '../../ui/Link';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { Disclosure } from '../../ui/Disclosure';
import { SelectControl } from '../../ui/Field';
import { FlowSteps } from '../../ui/FlowSteps';
import { SkeletonRows } from '../../ui/States';
import { PoolSetupSummary } from './PoolSetupSummary';
import './pools.css';
import {
  emptyDraft,
  instrumentChoices,
  instrumentReading,
  proposalResolver,
  proposedPool,
  registeredInstrument,
  suggestedName,
  toProposal,
  type DraftField,
  type ProposalDraft,
  type ProposedPool,
} from './poolForm';

/** One shared empty array, so the memos below hold while the venue has not answered. */
const NO_INSTRUMENTS: readonly RegisteredInstrument[] = [];

export function PoolProposalForm({
  onClose,
  onProposed,
}: {
  onClose: () => void;
  onProposed: (proposal: PoolProposalRecord) => void;
}) {
  const client = useDexClient();
  const live = useLive();
  const options = useAsync((signal) => client.admin.poolCreationOptions({ signal }), [client]);
  /**
   * The pair the operator last put through the venue's rules, with the draft it
   * came from, or null while they are still editing. Holding the values rather
   * than a flag is what makes the summary and the submission provably the same.
   */
  const [reviewed, setReviewed] = useState<ProposedPool | null>(null);
  /** True once the operator wrote the name themselves, which a suggestion must not overwrite. */
  const [nameWritten, setNameWritten] = useState(false);

  const instruments = options.data?.instruments ?? NO_INSTRUMENTS;
  const choices = useMemo(() => instrumentChoices(instruments), [instruments]);
  // The rules run against the catalogue as the venue last answered it. That
  // answer is read once, so the venue refuses the pair again on its own side.
  const resolver = useMemo(() => proposalResolver(instruments), [instruments]);
  const form = useForm<ProposalDraft>({
    defaultValues: emptyDraft(),
    resolver,
    mode: 'onTouched',
  });
  const { control, getValues, setValue, handleSubmit, watch } = form;
  const draft = watch();
  const previewBase = reviewed?.base ?? registeredInstrument(instruments, draft.base);
  const previewQuote = reviewed?.quote ?? registeredInstrument(instruments, draft.quote);

  const submit = useAction((proposed: ProposedPool) => client.admin.createPoolProposal(toProposal(proposed)));
  const reviewing = reviewed !== null;
  const heading = useRef<HTMLHeadingElement>(null);
  const previousReviewing = useRef(reviewing);
  useEffect(() => {
    if (previousReviewing.current === reviewing) return;
    previousReviewing.current = reviewing;
    heading.current?.focus();
  }, [reviewing]);
  const nothingToChoose = instruments.length === 0;
  const empty = options.data !== undefined && nothingToChoose;

  /**
   * A suggestion only fills a name the operator has not written in.
   *
   * `onUserEdit` fires on a keystroke and never on `setValue`, so a name this
   * writes stays open to the next suggestion, and one the operator typed does
   * not.
   */
  function suggest() {
    const suggested = suggestedName(getValues(), instruments);
    if (!nameWritten && suggested) setValue('name', suggested, { shouldValidate: false });
  }

  function text(name: DraftField, label: string) {
    return (
      <TextField
        control={control}
        id={`proposal-${name}`}
        name={name}
        label={label}
        onUserEdit={() => {
          submit.clearError();
          if (name === 'name') setNameWritten(true);
        }}
      />
    );
  }

  /**
   * One side of the pair, out of what the venue registers.
   *
   * The value a row carries is the whole instrument, its administrator and that
   * administrator's own id, so the operator never names a party by hand and
   * never writes an instrument the venue has not registered. The hint repeats
   * both parts, because the row's own text is only as long as it needs to be.
   *
   * The kit's own `SelectField` gives no way to hand React Hook Form the blur
   * and the ref it needs to mark the field touched and to focus it as a first
   * error, so this composes the same listbox parts around a controller.
   */
  function instrumentField(name: 'base' | 'quote', label: string) {
    return (
      <Controller
        control={control}
        name={name}
        render={({ field, fieldState }) => {
          const chosen = registeredInstrument(instruments, field.value);
          return (
            <SelectControl
              label={label}
              placeholder={empty ? 'Nothing registered' : 'Select an instrument'}
              disabled={nothingToChoose}
              value={field.value}
              onValueChange={(value) => {
                submit.clearError();
                field.onChange(value);
                queueMicrotask(suggest);
              }}
              onBlur={field.onBlur}
              ref={field.ref}
              {...(chosen
                ? {
                    hint: (
                      <>
                        <Mono>{chosen.id}</Mono>, {chosen.decimals} decimals
                        <br />
                        Admin <Mono>{chosen.admin}</Mono>
                      </>
                    ),
                  }
                : {})}
              {...(fieldState.error ? { error: fieldState.error.message } : {})}
              options={choices}
            />
          );
        }}
      />
    );
  }

  const conflict = errorCode(submit.error) === 'CONFLICT';

  // Store validated values so the review matches the proposed instrument pair.
  const startReview = handleSubmit((draft) => setReviewed(proposedPool(draft, instruments)));

  /** The pair as the operator picked it, named the way the rows named it. */
  function summary({ base, quote, draft }: ProposedPool) {
    return [
      { label: 'Pool name', value: draft.name },
      { label: 'Fee', value: formatFeeBps(draft.feeBps) },
      { label: 'DVV', value: options.data ? <Mono>{options.data.dvv}</Mono> : 'Unavailable' },
      { label: 'Base instrument', value: instrumentReading(base) },
      { label: 'Base admin', value: <Mono>{base.admin}</Mono> },
      { label: 'Quote instrument', value: instrumentReading(quote) },
      { label: 'Quote admin', value: <Mono>{quote.admin}</Mono> },
    ];
  }

  const submitProposal = handleSubmit(
    async (draft) => {
      // This resolves the pair against the catalogue the venue last answered
      // with, which is what the review showed. The venue checks the current
      // registration itself when the proposal arrives.
      const proposed = proposedPool(draft, instruments);
      setReviewed(proposed);
      if (!proposed) return;
      const created = await submit.perform(proposed);
      if (created && live()) onProposed(created);
    },
    () => setReviewed(null),
  );

  return (
    <div className="pool-flow-layout">
      <PoolSetupSummary
        name={reviewed?.draft.name ?? draft.name}
        base={previewBase}
        quote={previewQuote}
        feeBps={reviewed?.draft.feeBps ?? draft.feeBps}
      >
        <p>The DVV sets the initial price and creates the pool after reviewing your proposal.</p>
      </PoolSetupSummary>
      <Card className="pool-proposal-form">
        <CardHeader
          title={reviewing ? 'Review pool proposal' : 'Pool settings'}
          titleRef={heading}
          titleTabIndex={-1}
          actions={
            <Button type="button" size="sm" variant="ghost" onClick={onClose} disabled={submit.pending}>
              Cancel
            </Button>
          }
        />
        <form className="flex flex-col" onSubmit={startReview}>
          <FlowSteps label="Proposal progress" steps={['Configure', 'Review']} stage={reviewing ? 1 : 0} />
          {options.error ? (
            <Banner
              variant="warning"
              title="Could not load the registered instruments"
              size="compact"
              dismissible={false}
            >
              {options.error.message} <TextLink onClick={options.reload}>Try again</TextLink>
            </Banner>
          ) : options.loading && !options.data ? (
            <SkeletonRows rows={2} label="Loading pool settings" />
          ) : empty ? (
            <Banner variant="warning" title="No registered instruments" size="compact" dismissible={false}>
              The venue registers no instrument yet, so a pool has nothing to hold. Register a token first.
            </Banner>
          ) : null}

          {/*
          A reviewed draft is frozen where the browser freezes it, not through
          the form library: React Hook Form drops a disabled field from the
          values it hands `handleSubmit`, so routing the freeze through the
          kit's `readOnly` would have the submission receive an empty draft.
          `contents` keeps the grids below laying themselves out.

          The DVV configures the accounts, the LP token and the initial ratio
          when they accept, so the form asks for none of them.
        */}
          <fieldset disabled={reviewing} className={reviewing ? 'hidden' : 'contents'}>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {instrumentField('base', 'Base instrument')}
              {instrumentField('quote', 'Quote instrument')}
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {text('name', 'Pool name')}
              {text('feeBps', 'Fee, bps')}
            </div>
          </fieldset>

          {options.data && !reviewing ? (
            <Disclosure summary="DVV and factory">
              <DataList
                items={[
                  {
                    label: 'DVV',
                    value: <Mono>{options.data.dvv}</Mono>,
                  },
                  {
                    label: 'Factory',
                    value: <Mono>{options.data.factoryId}</Mono>,
                  },
                ]}
              />
            </Disclosure>
          ) : null}

          {submit.error ? (
            <Banner
              variant={conflict ? 'warning' : 'error'}
              title={conflict ? 'Already taken' : undefined}
              size="compact"
              dismissible={false}
            >
              {submit.error.message}
            </Banner>
          ) : null}

          {reviewed ? (
            <div className="flex flex-col gap-6">
              <p className="pool-context-note">Check the pool name, token pair, fee and DVV before submitting.</p>
              <DataList items={summary(reviewed)} />
              <div className="mt-3 flex items-center gap-3">
                <LoadingButton
                  type="button"
                  loading={submit.pending}
                  disabled={submit.pending}
                  onClick={submitProposal}
                >
                  Submit proposal
                </LoadingButton>
                <Button type="button" variant="ghost" disabled={submit.pending} onClick={() => setReviewed(null)}>
                  Edit
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-3">
              <Button type="submit">Review</Button>
            </div>
          )}
        </form>
      </Card>
    </div>
  );
}
