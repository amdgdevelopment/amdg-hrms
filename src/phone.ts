// The number behind "Call emergency contact". The field is free text ("Dad 98777 22222 - 98888 33333"), so only a
// clear phone number is accepted: digits are joined across a single space or hyphen only, so " - " or a comma keeps
// two numbers apart. '' = not sure.

// How the ten digits of an Indian number are commonly spaced. With +91 or 0 in front, STD-code spacing too.
const MOBILE = ['10', '5,5', '3,3,4', '4,3,3'];
const PREFIXED = [...MOBILE, '3,7', '4,6'];

function indian(run: string) {
  const prefix = /^(?:\+91[ -]?|0[ -]?)/.exec(run)?.[0] || '';
  const groups = run.slice(prefix.length).split(/[ -]/);
  const first = prefix ? /^[1-9]/ : /^[6-9]/; // without a prefix, mobiles only
  const found: { from: number; to: number; digits: string }[] = [];
  // A prefixed number starts right after its prefix; otherwise other figures may come before it ("Flat 12 98777 22222").
  for (let from = 0; from < (prefix ? 1 : groups.length); from++) {
    for (let to = from + 1; to <= Math.min(groups.length, from + 3); to++) {
      const part = groups.slice(from, to), digits = part.join('');
      if (first.test(digits) && digits.length === 10 && (prefix ? PREFIXED : MOBILE).includes(part.map((g) => g.length).join())) found.push({ from, to, digits });
    }
  }
  const [a, b] = found;
  if (!a || (b && b.from < a.to)) return ''; // two overlapping readings: not sure
  return prefix.replace(/[ -]/g, '') + a.digits;
}

function pickPhone(text: string): string {
  // Each run is an optional + and digit groups separated by single spaces or hyphens.
  for (const m of text.matchAll(/\+?\d+(?:[ -]\d+)*/g)) {
    const run = m[0];
    if (run.startsWith('+') && !run.startsWith('+91')) {
      const digits = run.replace(/\D/g, '');
      // "+1 555.1234" goes on past the run: dialling only the first part would be wrong.
      const goesOn = /^[-.()]\d/.test(m.input.slice(m.index + run.length));
      // Eight or more digits after a hyphen are a second number, not the rest of this one.
      const two = /-\d{8}/.test(run);
      if (digits.length >= 7 && digits.length <= 15 && !goesOn && !two) return `+${digits}`;
    } else {
      const number = indian(run);
      if (number) return number;
    }
  }
  return '';
}

export { pickPhone };
