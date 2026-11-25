import type { DexClient } from '@canton-dex/client';
import { Banner, Card, CardHeader, Checkbox, Label, LoadingButton as Button, TextField } from '@openzeppelin/ui-components';
import { useForm, type FieldErrors, type Resolver } from 'react-hook-form';
import { useAction, useLive } from '../../app/useAsync';
import { describeDocument, documentTemplates, toDocument } from './documents';

interface Application {
  legalName: string;
  countryCode: string;
  chosen: string[];
}

const issue = (message: string) => ({ type: 'venue', message });

/** Checks the venue's application limits before submission. */
const applicationResolver: Resolver<Application> = (values) => {
  const errors: FieldErrors<Application> = {};
  const legalName = values.legalName.trim();
  if (!legalName) errors.legalName = issue('Legal name is required');
  else if (legalName.length > 120) errors.legalName = issue('Legal name must be at most 120 characters');
  if (!/^[A-Z]{2}$/.test(values.countryCode)) errors.countryCode = issue('Use a two-letter ISO country code');
  if (values.chosen.length === 0) errors.chosen = issue('Choose at least one supporting document');
  return Object.keys(errors).length === 0 ? { values, errors: {} } : { values: {}, errors };
};

export function ApplicationForm({ client, onSubmitted }: { client: DexClient; onSubmitted: () => void }) {
  const live = useLive();
  const { control, setValue, handleSubmit, watch, formState: { errors } } = useForm<Application>({
    defaultValues: { legalName: '', countryCode: '', chosen: [] },
    resolver: applicationResolver,
    mode: 'onTouched',
  });
  const chosen = watch('chosen');

  const submit = useAction((values: Application) =>
    client.onboarding.submitApplication({
      legalName: values.legalName.trim(),
      countryCode: values.countryCode,
      documents: documentTemplates.filter((template) => values.chosen.includes(template.fileName)).map(toDocument),
    }),
  );

  const toggle = (fileName: string) => {
    const next = chosen.includes(fileName) ? chosen.filter((name) => name !== fileName) : [...chosen, fileName];
    setValue('chosen', next, { shouldValidate: true });
  };

  async function send(values: Application) {
    const accepted = await submit.perform(values);
    if (accepted && live()) onSubmitted();
  }

  return (
    <Card>
      <CardHeader><h2>Submit your application</h2></CardHeader>
      <form className="flex flex-col gap-6 p-6" onSubmit={(event) => { void handleSubmit(send)(event); }}>
        <div className="application-fields">
          <TextField control={control} id="application-legal-name" name="legalName" label="Legal name" />
          <TextField
            control={control}
            id="application-country"
            name="countryCode"
            label="Country of incorporation"
            placeholder="Country code"
            onUserEdit={(value) => { setValue('countryCode', value.toUpperCase()); }}
          />
        </div>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-xs font-medium">Supporting documents</legend>
          {documentTemplates.map((template) => (
            <Label key={template.fileName} className="onboarding-option">
              <Checkbox
                aria-label={template.fileName}
                checked={chosen.includes(template.fileName)}
                onCheckedChange={() => { toggle(template.fileName); }}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-1">
                <span className="break-words">{template.fileName}</span>
                <span className="text-muted-foreground text-xs">{describeDocument(template)}</span>
              </span>
            </Label>
          ))}
          {errors.chosen && <p className="text-destructive text-[0.75rem]">{errors.chosen.message}</p>}
        </fieldset>
        {submit.error && <Banner variant="error" size="compact" dismissible={false}>{submit.error.message}</Banner>}
        <div className="flex flex-col items-center gap-3">
          <Button type="submit" loading={submit.pending} disabled={submit.pending} className="w-full">Submit application</Button>
          <span className="text-muted-foreground text-xs">{chosen.length} document{chosen.length === 1 ? '' : 's'} selected</span>
        </div>
      </form>
    </Card>
  );
}
