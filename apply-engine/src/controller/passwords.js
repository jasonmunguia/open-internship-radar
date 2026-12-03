const DIGITS = "1234567890";

const CHARACTER_CLASSES = Object.freeze({
  lowercase: value => /[a-z]/.test(value),
  uppercase: value => /[A-Z]/.test(value),
  digit: value => /\d/.test(value),
  number: value => /\d/.test(value),
  special: value => /[^A-Za-z0-9]/.test(value),
  symbol: value => /[^A-Za-z0-9]/.test(value)
});

function constraintConflict(message) {
  return new RangeError(`Password constraint conflict: ${message}`);
}

function requireLength(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer.`);
  }
}

function requiredClasses(constraints) {
  const declared = constraints.requiredCharacterClasses ?? constraints.characterClasses ?? [];
  const classes = Array.isArray(declared)
    ? declared
    : Object.entries(declared).filter(([, required]) => required).map(([name]) => name);

  for (const name of classes) {
    if (!Object.hasOwn(CHARACTER_CLASSES, name)) {
      throw constraintConflict(`unrecognized character class ${String(name)}.`);
    }
  }

  return classes;
}

export function extendPasswordStem(stem, constraints = {}) {
  if (typeof stem !== "string") {
    throw new TypeError("Password stem must be a string.");
  }
  if (constraints === null || typeof constraints !== "object" || Array.isArray(constraints)) {
    throw new TypeError("Password constraints must be an object.");
  }

  const minLength = constraints.minLength ?? stem.length;
  requireLength(minLength, "Minimum length");
  const classes = requiredClasses(constraints);
  const needsDigit = classes.includes("digit") || classes.includes("number");
  if (constraints.maxLength !== undefined) {
    requireLength(constraints.maxLength, "Maximum length");
    if (minLength > constraints.maxLength || stem.length > constraints.maxLength) {
      throw constraintConflict("minimum and maximum lengths cannot be satisfied.");
    }
  }

  let password = stem;
  while (password.length < minLength || (needsDigit && !CHARACTER_CLASSES.digit(password))) {
    if (constraints.maxLength !== undefined && password.length === constraints.maxLength) {
      throw constraintConflict("digit extension cannot satisfy required character class digit.");
    }
    password += DIGITS[(password.length - stem.length) % DIGITS.length];
  }

  for (const characterClass of classes) {
    if (!CHARACTER_CLASSES[characterClass](password)) {
      throw constraintConflict(
        `digit extension cannot satisfy required character class ${characterClass}.`
      );
    }
  }

  return password;
}

export function passwordSatisfies(password, constraints = {}) {
  if (typeof password !== "string" || !password) return false;
  try {
    return extendPasswordStem(password, constraints) === password;
  } catch {
    return false;
  }
}
