"""Central redaction of PII- and credential-shaped text before it is logged or audited."""

import re

PII_PATTERNS = (
    re.compile(r"[\w.+-]+@[\w-]+\.[\w.-]+"),
    re.compile(r"\+\d[\d\s().-]{8,}\d|\(\d{3}\)\s?\d{3}[-.\s]?\d{4}"),
    re.compile(r"\b\d{3}-\d{2}-\d{4}\b"),
)
SECRET_PATTERNS = (
    re.compile(r"(?i)\b(token|api[_-]?key|secret|password|passwd|salt|authorization)\s*[:=]\s*['\"]?[^\s,;'\"]+['\"]?"),
    re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._\-+/=]{8,}"),
)


def redact(text):
    redacted = str(text)
    for pattern in (*PII_PATTERNS, *SECRET_PATTERNS):
        redacted = pattern.sub("[REDACTED]", redacted)
    return redacted
