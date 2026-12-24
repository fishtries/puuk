"""Exercise Wave against a small isolated Qdrant collection."""
import test_db_path  # noqa: F401
import uuid
from unittest.mock import patch

import numpy as np
from qdrant_client import QdrantClient, models


def empty_wave_catalog():
    from config import COLLECTION_NAME

    local = QdrantClient(":memory:")
    local.create_collection(COLLECTION_NAME, vectors_config=models.VectorParams(
        size=400, distance=models.Distance.COSINE,
    ))
    return local


def use_local_wave_catalog(case):
    import api
    from config import COLLECTION_NAME
    from routers import wave_recommendations
    from services import recommendation_service

    local = empty_wave_catalog()
    case.addCleanup(local.close)
    vectors = np.random.default_rng(19).standard_normal((24, 400)).astype(np.float32)
    local.upsert(COLLECTION_NAME, [
        models.PointStruct(id=str(uuid.UUID(int=i)), vector=vector.tolist(),
                           payload={"artist": f"Artist {i}", "title": f"Track {i}", "needs_embedding": False})
        for i, vector in enumerate(vectors, 1)
    ])
    for module in (api, wave_recommendations, recommendation_service):
        replacement = patch.object(module, "client", local)
        replacement.start()
        case.addCleanup(replacement.stop)
