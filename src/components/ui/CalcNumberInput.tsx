import React, { useEffect, useState } from 'react';
import { Calculator } from 'lucide-react';
import { computeSteppedNumber, formatDozenHint } from '../../lib/smartErp';
import { evaluateCalcExpression } from '../../lib/validation';

interface CalcNumberInputProps {
  id?: string;
  value: number | string;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  integerOnly?: boolean;
  step?: string;
  placeholder?: string;
  disabled?: boolean;
  showDozenHint?: boolean;
  className?: string;
  ariaLabel?: string;
}

export function CalcNumberInput({
  id,
  value,
  onChange,
  min = 0,
  max,
  integerOnly = false,
  placeholder = '0 or =12*20',
  disabled = false,
  showDozenHint = false,
  className = '',
  ariaLabel,
}: CalcNumberInputProps) {
  const [text, setText] = useState(value === '' || value === null || value === undefined ? '' : String(value));
  const [error, setError] = useState<string | null>(null);
  const [lastValid, setLastValid] = useState<number>(Number(value) || 0);

  useEffect(() => {
    const nextStr = value === '' || value === null || value === undefined ? '' : String(value);
    setText(nextStr);
    const num = Number(value);
    if (Number.isFinite(num)) setLastValid(num);
    setError(null);
  }, [value]);

  const isExpression = /[+\-*/()=]/.test(text.trim());
  const preview = isExpression ? evaluateCalcExpression(text) : null;
  const dozenHint = showDozenHint && !isExpression && !error ? formatDozenHint(Number(text)) : null;

  const commit = (revertOnInvalid = false) => {
    const trimmed = text.trim();
    if (!trimmed) {
      setError(null);
      const fallback = min ?? 0;
      setLastValid(fallback);
      onChange(fallback);
      setText(String(fallback));
      return;
    }

    const res = evaluateCalcExpression(trimmed);
    if (!res.ok) {
      if (revertOnInvalid) {
        setText(String(lastValid));
        setError(`Reverted invalid input — kept ${lastValid}`);
      } else {
        setError(res.error ?? 'Invalid expression');
      }
      return;
    }

    let finalVal = integerOnly ? Math.round(res.value) : Math.round(res.value * 100) / 100;
    if (min !== undefined && finalVal < min) finalVal = min;
    if (max !== undefined && finalVal > max) finalVal = max;

    setError(null);
    setLastValid(finalVal);
    setText(String(finalVal));
    onChange(finalVal);
  };

  return (
    <div className="relative">
      <div className="relative flex items-center">
        <input
          id={id}
          type="text"
          inputMode="decimal"
          disabled={disabled}
          value={text}
          aria-label={ariaLabel}
          placeholder={placeholder}
          onFocus={(e) => {
            if (!isExpression) e.currentTarget.select();
          }}
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            setError(null);
            if (/^-?\d+(\.\d+)?$/.test(next.trim())) {
              const n = Number(next.trim());
              if (Number.isFinite(n)) {
                let bounded = max !== undefined ? Math.min(max, n) : n;
                if (min !== undefined) bounded = Math.max(min, bounded);
                const committed = integerOnly ? Math.round(bounded) : bounded;
                setLastValid(committed);
                onChange(committed);
              }
            }
          }}
          onBlur={() => commit(true)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit(false);
              return;
            }
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const stepAmt = e.shiftKey ? 12 : 1;
              const delta = e.key === 'ArrowUp' ? stepAmt : -stepAmt;
              const base = Number.isFinite(Number(text)) ? Number(text) : lastValid;
              const nextVal = computeSteppedNumber(base, delta, min, max, integerOnly);
              setError(null);
              setLastValid(nextVal);
              setText(String(nextVal));
              onChange(nextVal);
            }
          }}
          className={`w-full h-9 px-3 pr-8 bg-[#0e1116] border ${
            error ? 'border-red-500/70' : 'border-[#262d38]'
          } rounded text-xs font-mono tabular-nums text-[#e6edf3] placeholder-[#6b7685] focus:outline-none focus:border-[#3b82f6] disabled:opacity-50 ${className}`}
        />
        <Calculator
          className="w-3.5 h-3.5 text-[#6b7685] absolute right-2.5 pointer-events-none"
          aria-hidden="true"
        />
      </div>
      {isExpression && preview?.ok && !error && (
        <p className="mt-0.5 text-[10px] font-mono tabular-nums text-[#93c5fd]">
          = {integerOnly ? Math.round(preview.value) : Math.round(preview.value * 100) / 100} (Enter to apply)
        </p>
      )}
      {dozenHint && (
        <p className="mt-0.5 text-[10px] font-mono tabular-nums text-[#9aa5b4]">
          ≈ {dozenHint}
        </p>
      )}
      {error && <p className="mt-0.5 text-[10px] text-red-300">{error}</p>}
    </div>
  );
}
