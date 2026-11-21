# CE security service. Secrets come from the environment (CE_MASTER_KEY, CE_INTERNAL_TOKEN).
FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY ce_security ./ce_security
EXPOSE 8100
USER nobody
CMD ["uvicorn", "ce_security.api.app:app", "--host", "0.0.0.0", "--port", "8100"]
