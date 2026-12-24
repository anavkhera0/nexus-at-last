import React, { useEffect, useState } from 'react';
import { Calculator } from 'lucide-react';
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
  className = '',
  ariaLabel,
}: CalcNumberInputProps) {
  const [text, setText] = useState(value === '' || value === null || value === undefined ? '' : String(value));
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setText(value === '' || value === null || value === undefined ? '' : String(value));
    setError(null);
  }, [value]);

  const isExpression = /[+\-*/()=]/.test(text.trim());
  const preview = isExpression ? evaluateCalcExpression(text) : null;

  const commit = () => {
    const trimmed = text.trim();
    if (!trimmed) {
      setError(null);
      onChange(min ?? 0);
      setText(String(min ?? 0));
      return;
    }

    const res = evaluateCalcExpression(trimmed);
    if (!res.ok) {
      setError(res.error ?? 'Invalid expression');
      return;
    }

    let finalVal = integerOnly ? Math.round(res.value) : Math.round(res.value * 100) / 100;
    if (min !== undefined && finalVal < min) finalVal = min;
    if (max !== undefined && finalVal > max) finalVal = max;

    setError(null);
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
          onChange={(e) => {
            const next = e.target.value;
            setText(next);
            setError(null);
            if (/^-?\d+(\.\d+)?$/.test(next.trim())) {
              const n = Number(next.trim());
              if (Number.isFinite(n)) {
                let bounded = max !== undefined ? Math.min(max, n) : n;
                if (min !== undefined) bounded = Math.max(min, bounded);
                onChange(integerOnly ? Math.round(bounded) : bounded);
              }
            }
          }}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              commit();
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
          = {integerOnly ? Math.round(preview.value) : Math.round(preview.value * 100) / 100} (press Enter)
        </p>
      )}
      {error && <p className="mt-0.5 text-[10px] text-red-300">{error}</p>}
    </div>
  );
}
