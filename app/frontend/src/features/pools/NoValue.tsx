/** A dash in a table cell that has no value, which assistive technology reads as `None`. */
export function NoValue() {
  return (
    <>
      <span aria-hidden="true">—</span>
      <span className="sr-only">None</span>
    </>
  );
}
