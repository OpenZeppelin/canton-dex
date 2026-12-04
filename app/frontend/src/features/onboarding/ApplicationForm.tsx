import type { DexClient } from '@canton-dex/client';
import { OnboardingApplication } from '@canton-dex/shared';
import { Card, CardHeader, Checkbox, Label, LoadingButton, TextField } from '@openzeppelin/ui-components';
import { Value } from '@sinclair/typebox/value';
import { useEffect } from 'react';
import { useForm, type FieldErrors, type Resolver } from 'react-hook-form';
import { ErrorBanner, useAction } from '../../app/async';

import { describeDocument, documentTemplates, toDocument } from './documents';
import { formatCount } from './helpers';

/** The application as the trader has typed it so far. */
export interface ApplicationFields extends Pick<OnboardingApplication, 'legalName' | 'countryCode'> {
  chosenFileNames: string[];
}

const createFieldError = (message: string) => ({ type: 'venue', message });

/** Checks the fields against the API's own schema, so the form and the backend cannot disagree. */
const applicationResolver: Resolver<ApplicationFields> = (values) => {
  const { legalName, countryCode, documents } = OnboardingApplication.properties;
  const errors: FieldErrors<ApplicationFields> = {};
  const name = values.legalName.trim();
  if (!name) errors.legalName = createFieldError('Legal name is required');
  else if (!Value.Check(legalName, name))
    errors.legalName = createFieldError(`Legal name must be at most ${String(legalName.maxLength)} characters`);
  if (!Value.Check(countryCode, values.countryCode))
    errors.countryCode = createFieldError('Use a two-letter ISO country code');
  const chosen = values.chosenFileNames.length;
  if (documents.minItems !== undefined && chosen < documents.minItems)
    errors.chosenFileNames = createFieldError(
      documents.minItems === 1
        ? 'Choose at least one supporting document'
        : `Choose at least ${String(documents.minItems)} supporting documents`,
    );
  else if (documents.maxItems !== undefined && chosen > documents.maxItems)
    errors.chosenFileNames = createFieldError(`Choose at most ${String(documents.maxItems)} supporting documents`);
  return Object.keys(errors).length === 0 ? { values, errors: {} } : { values: {}, errors };
};

/** Starts from `draft`, what the trader typed before the form last left the screen, and reports every change. */
export function ApplicationForm({
  client,
  draft,
  onDraftChange,
  onSubmitted,
}: {
  client: DexClient;
  draft: ApplicationFields | undefined;
  onDraftChange: (fields: ApplicationFields) => void;
  onSubmitted: () => void;
}) {
  const {
    control,
    setValue,
    handleSubmit,
    watch,
    subscribe,
    formState: { errors },
  } = useForm<ApplicationFields>({
    defaultValues: draft ?? { legalName: '', countryCode: '', chosenFileNames: [] },
    resolver: applicationResolver,
    mode: 'onTouched',
  });
  useEffect(
    () =>
      subscribe({
        formState: { values: true },
        callback: ({ values }) => {
          onDraftChange(values);
        },
      }),
    [subscribe, onDraftChange],
  );
  const chosenFileNames = watch('chosenFileNames');
  const submit = useAction(async (fields: ApplicationFields) => {
    await client.onboarding.submitApplication({
      legalName: fields.legalName.trim(),
      countryCode: fields.countryCode,
      documents: documentTemplates
        .filter((template) => fields.chosenFileNames.includes(template.fileName))
        .map(toDocument),
    });
    onSubmitted();
  });
  const toggle = (fileName: string) => {
    const next = chosenFileNames.includes(fileName)
      ? chosenFileNames.filter((name) => name !== fileName)
      : [...chosenFileNames, fileName];
    setValue('chosenFileNames', next, { shouldValidate: true });
  };

  return (
    <Card className="workspace-card application-card">
      <CardHeader>
        <h2>Submit your application</h2>
      </CardHeader>
      <form
        className="flex flex-col gap-6 p-6"
        onSubmit={(event) => {
          void handleSubmit(submit.perform)(event);
        }}
      >
        <div className="application-fields">
          <TextField control={control} id="application-legal-name" name="legalName" label="Legal name" />
          <TextField
            control={control}
            id="application-country"
            name="countryCode"
            label="Country of incorporation"
            placeholder="Country code"
            onUserEdit={(value) => {
              setValue('countryCode', value.toUpperCase());
            }}
          />
        </div>
        <fieldset
          className="flex flex-col gap-2"
          aria-describedby={errors.chosenFileNames ? 'document-error' : undefined}
        >
          <legend className="document-legend">Supporting documents</legend>
          <p className="field-note">Select at least one sample document.</p>
          {documentTemplates.map((template) => (
            <Label key={template.fileName} className="onboarding-option">
              <Checkbox
                aria-label={template.fileName}
                checked={chosenFileNames.includes(template.fileName)}
                onCheckedChange={() => {
                  toggle(template.fileName);
                }}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="break-words">{template.fileName}</span>
                <span className="text-muted-foreground text-xs">{describeDocument(template)}</span>
              </span>
            </Label>
          ))}
          {errors.chosenFileNames && (
            <p id="document-error" role="alert" className="text-destructive text-[0.75rem]">
              {errors.chosenFileNames.message}
            </p>
          )}
        </fieldset>
        <ErrorBanner error={submit.error} size="compact" />
        <div className="flex flex-col items-center gap-3">
          <LoadingButton
            type="submit"
            loading={submit.pending}
            disabled={submit.pending}
            className="workspace-primary w-full"
          >
            Submit application
          </LoadingButton>
          <span className="text-muted-foreground text-xs">
            {formatCount(chosenFileNames.length, 'document')} selected
          </span>
        </div>
      </form>
    </Card>
  );
}
