import { Banner, CardContent, Checkbox, Label, LoadingButton as Button, TextField } from '@openzeppelin/ui-components';
import { useForm, type FieldErrors, type Resolver } from 'react-hook-form';
import { useDemoApi, useDexClient, useWallet } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import type { Onboarding, PoolAccessStatus, PoolSummary } from '../../lib/api/types';
import { applicationLimits, COUNTRY_CODE_PATTERN } from '../../lib/api/types';
import { documentCategoryLabels, onboardingStatusLabels, onboardingStatusTones, poolNameOf } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { Disclosure } from '../../ui/Disclosure';
import { ErrorState, Loading, RefreshFailure } from '../../ui/States';
import { DocumentList } from './DocumentList';
import { LedgerConfirmations } from './LedgerConfirmations';
import { Note } from '../../ui/Note';
import { PageHeader } from '../../ui/PageHeader';
import { documentTemplates, formatSize, toDocument } from './documents';
import { PartyRegistration } from './PartyRegistration';
import { OnboardingJourney } from './OnboardingJourney';
import { hasPendingOnboardingOperation, isSettling, isWorking } from './progress';
import { usePoolCatalogue } from '../pools/PoolStatus';
import { usePoolAccess } from '../pools/usePoolAccess';
import './onboarding.css';

export function TraderOnboarding() {
  const client = useDexClient();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client], {
    pollWhile: isSettling,
    intervalMs: (data) => pollingInterval(hasPendingOnboardingOperation(data)),
  });
  // Both reads keep polling, so pools granted after onboarding still appear here.
  const pools = usePoolCatalogue();
  const access = usePoolAccess();

  // A refresh keeps the current application on screen.
  if (onboarding.loading && onboarding.data === undefined) return <Loading label="Loading your onboarding" />;
  if (onboarding.error && onboarding.data === undefined) {
    return <ErrorState error={onboarding.error} onRetry={onboarding.reload} />;
  }

  return (
    <div className="onboarding-page flex flex-col gap-6 fade-in">
      <PageHeader title="Onboarding" description="Set up your trading account." />

      {onboarding.error && onboarding.data !== undefined ? (
        <RefreshFailure error={onboarding.error} onRetry={onboarding.reload} />
      ) : null}
      {pools.error ? <RefreshFailure error={pools.error} onRetry={pools.reload} /> : null}
      {access.error ? <RefreshFailure error={access.error} onRetry={access.reload} /> : null}

      <div className="onboarding-journey-panel">
        <OnboardingJourney onboarding={onboarding.data ?? null} />
      </div>

      {onboarding.data ? (
        <OnboardingProgress
          onboarding={onboarding.data}
          pools={pools.data ?? []}
          access={access.data}
          onChanged={onboarding.reload}
        />
      ) : (
        <ApplicationForm onSubmitted={onboarding.reload} />
      )}
    </div>
  );
}

interface Application {
  legalName: string;
  countryCode: string;
  chosen: string[];
}

/** The venue's own bounds, checked here so an application is not sent to be refused. */
const applicationResolver: Resolver<Application> = (values) => {
  const found: FieldErrors<Application> = {};
  const legalName = values.legalName.trim();
  if (!legalName) {
    found.legalName = { type: 'venue', message: 'Legal name is required' };
  } else if (legalName.length > applicationLimits.legalNameMaxLength) {
    // The backend carries the same bound, so a longer name is refused there.
    found.legalName = {
      type: 'venue',
      message: `Legal name must be at most ${applicationLimits.legalNameMaxLength} characters`,
    };
  }
  if (!COUNTRY_CODE_PATTERN.test(values.countryCode)) {
    found.countryCode = {
      type: 'venue',
      message: 'Use a two-letter ISO country code, such as PT',
    };
  }
  const { documentsMin, documentsMax } = applicationLimits;
  if (values.chosen.length < documentsMin || values.chosen.length > documentsMax) {
    found.chosen = {
      type: 'venue',
      message: `Attach between ${documentsMin} and ${documentsMax} documents`,
    };
  }
  return Object.keys(found).length === 0 ? { values, errors: {} } : { values: {}, errors: found };
};

function ApplicationForm({ onSubmitted }: { onSubmitted: () => void }) {
  const client = useDexClient();
  const live = useLive();
  const {
    control,
    getValues,
    setValue,
    handleSubmit,
    watch,
    formState: { errors },
  } = useForm<Application>({
    defaultValues: { legalName: '', countryCode: '', chosen: [] },
    resolver: applicationResolver,
    mode: 'onTouched',
  });

  const chosen = watch('chosen');

  const submit = useAction(() => {
    const values = getValues();
    return client.onboarding.submitApplication({
      legalName: values.legalName.trim(),
      countryCode: values.countryCode,
      documents: documentTemplates.filter((template) => values.chosen.includes(template.key)).map(toDocument),
    });
  });

  const toggle = (key: string) =>
    setValue('chosen', chosen.includes(key) ? chosen.filter((candidate) => candidate !== key) : [...chosen, key], {
      shouldValidate: true,
    });

  async function send() {
    await submit.perform();
    if (live()) onSubmitted();
  }

  return (
    <Card>
      <CardHeader title="Submit your application" />
      <form className="flex flex-col gap-6 p-6" onSubmit={handleSubmit(send)}>
        <div className="application-fields">
          <TextField
            control={control}
            id="application-legal-name"
            name="legalName"
            label="Legal name"
            placeholder="Registered name of your firm"
          />
          <TextField
            control={control}
            id="application-country"
            name="countryCode"
            label="Country of incorporation"
            placeholder="PT"
            onUserEdit={(value) =>
              setValue('countryCode', value.toUpperCase(), {
                shouldValidate: false,
              })
            }
          />
        </div>
        <fieldset className="flex flex-col gap-2">
          <legend className="text-xs font-medium" style={{ marginBottom: '0.5rem' }}>
            Supporting documents
          </legend>
          <Note tone="demo">Test documents: no files are uploaded</Note>
          {documentTemplates.map((template) => (
            <Label
              key={template.key}
              className="application-document hover:bg-surface flex items-center gap-3 rounded-xl border p-4 text-sm"
            >
              <Checkbox checked={chosen.includes(template.key)} onCheckedChange={() => toggle(template.key)} />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="break-words">{template.fileName}</span>
                <span className="text-muted-foreground text-xs">
                  {documentCategoryLabels[template.category]} · {formatSize(template.sizeBytes)}
                </span>
              </span>
            </Label>
          ))}
          {errors.chosen ? <p className="text-destructive text-[0.75rem]">{errors.chosen.message}</p> : null}
        </fieldset>
        {submit.error ? (
          <Banner variant="error" size="compact" dismissible={false}>
            {submit.error.message}
          </Banner>
        ) : null}
        <div className="flex flex-col items-center gap-3">
          <Button type="submit" loading={submit.pending} className="w-full">
            Submit application
          </Button>
          <span className="text-muted-foreground text-xs">
            {chosen.length} document{chosen.length === 1 ? '' : 's'} attached
          </span>
        </div>
      </form>
    </Card>
  );
}

function OnboardingProgress({
  onboarding,
  pools,
  access,
  onChanged,
}: {
  onboarding: Onboarding;
  pools: PoolSummary[];
  access: PoolAccessStatus[] | undefined;
  onChanged: () => void;
}) {
  const demo = useDemoApi();
  const wallet = useWallet();
  const review = onboarding.review;
  const rejected = review?.decision === 'REJECTED';
  const approvedNames = (review?.approvedPoolIds ?? []).map((poolId) => poolNameOf(pools, poolId));

  const sections = [
    {
      title: 'Your details',
      body: (
        <Disclosure summary="Application details">
          <DataList
            items={[
              { label: 'Legal name', value: onboarding.application.legalName },
              { label: 'Country', value: onboarding.application.countryCode },
              {
                label: 'Documents',
                value: <DocumentList application={onboarding.application} />,
              },
            ]}
          />
        </Disclosure>
      ),
    },
    {
      title: 'Venue review',
      body: review ? (
        <div className="flex flex-col gap-2">
          {/* A badge states one thing, so it hugs its own words rather than
              stretching across the step. */}
          <div className="flex items-center gap-3">
            <StatusBadge tone={rejected ? 'danger' : 'success'} label={rejected ? 'Rejected' : 'Approved'} />
          </div>
          <p className="text-muted-foreground text-xs">
            {rejected ? 'No pool access granted' : `Approved for ${approvedNames.join(', ')}`}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          <p className="text-muted-foreground text-xs">Waiting for the venue operator</p>
          <div>
            <Button size="sm" variant="secondary" onClick={onChanged}>
              Check for updates
            </Button>
          </div>
        </div>
      ),
    },
    {
      title: 'Party registration',
      body: (
        <PartyRegistration
          onboarding={onboarding}
          onChanged={onChanged}
          demo={demo ?? undefined}
          wallet={wallet ?? undefined}
        />
      ),
    },
    {
      title: 'Pool access',
      body:
        onboarding.ledgerSteps.length > 0 ? (
          <LedgerConfirmations onboarding={onboarding} pools={pools} access={access} />
        ) : null,
    },
  ];

  return (
    <Card>
      <CardHeader
        title={onboarding.application.legalName}
        description={`Reference ${onboarding.id}`}
        actions={
          <StatusBadge
            tone={onboardingStatusTones[onboarding.status]}
            dot={isWorking(onboarding)}
            label={onboardingStatusLabels[onboarding.status]}
          />
        }
      />
      <CardContent className="onboarding-track p-6">
        <ol className="onboarding-details" aria-label="Onboarding details">
          {sections
            .filter((section) => section.body !== null)
            .map((section) => (
              <li key={section.title}>
                <h3 className="text-sm font-medium">{section.title}</h3>
                <div className="mt-3">{section.body}</div>
              </li>
            ))}
        </ol>
      </CardContent>
    </Card>
  );
}
