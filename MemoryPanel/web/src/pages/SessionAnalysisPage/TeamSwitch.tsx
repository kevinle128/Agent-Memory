import { useEffect, useRef } from 'react';
import { Switch } from 'tea-component';

/**
 * The switch of a team. While it saves it is not `disabled`, which would move the keyboard focus to the page: it looks
 * disabled and says so, and the store sends nothing more.
 */
export function TeamSwitch(props: {
  on: boolean;
  /** It cannot be used at all. */
  unusable: boolean;
  saving: boolean;
  label: string;
  onToggle: (on: boolean) => void;
}) {
  const box = useRef<HTMLSpanElement>(null);
  // The Tea switch does not pass `aria-disabled` to its input, so it is set there.
  useEffect(() => {
    const input = box.current?.querySelector('input');
    if (props.saving) input?.setAttribute('aria-disabled', 'true');
    else input?.removeAttribute('aria-disabled');
  }, [props.saving]);

  return (
    <span ref={box}>
      <Switch
        value={props.on}
        disabled={props.unusable}
        className={props.saving ? 'is-disabled' : undefined}
        onChange={props.onToggle}
        aria-label={props.label}
      />
    </span>
  );
}
