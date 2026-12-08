# CE analytics image: runs score_job (and can run the assistant API).
# Built by the score-job service in docker-compose.yml.
FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

WORKDIR /app

COPY requirements.txt .
RUN pip install -r requirements.txt

COPY ce_analytics ./ce_analytics
COPY scripts ./scripts

# Non-root user; /state holds score_state.json (named volume in compose)
RUN useradd --create-home --uid 10001 ce \
 && mkdir -p /state && chown ce:ce /state
USER ce

ENV CE_SCORE_STATE=/state/score_state.json

# One scoring run; docker-compose wraps it in a 15-minute loop
CMD ["python", "-m", "ce_analytics.score_job"]
