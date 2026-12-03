from fastapi import FastAPI

app = FastAPI(title="DataShadow Web API", version="0.1.0")


@app.get("/health")
@app.get("/healthz")
def health() -> dict[str, str]:
    """Liveness check endpoint (returns no sensitive state)."""
    return {"status": "ok"}
