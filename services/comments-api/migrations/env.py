import asyncio
from logging.config import fileConfig

from alembic import context
from sqlalchemy import pool
from sqlalchemy.ext.asyncio import create_async_engine

from app.config import get_settings
from app.models import Base

config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)

target_metadata = Base.metadata

# The URL comes from the app settings' build_database_url(), the same source the
# app uses. With db_secret_arn set it has no credentials; run_migrations_online
# connects through app.db._connect, which reads them from Secrets Manager. The URL
# is passed straight to the engine, never through config.set_main_option:
# configparser does %-interpolation and would mangle any %XX in a URL.


def run_migrations_offline() -> None:
    context.configure(
        url=get_settings().build_database_url(),
        target_metadata=target_metadata,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
    )
    with context.begin_transaction():
        context.run_migrations()


def _run(connection) -> None:
    context.configure(connection=connection, target_metadata=target_metadata, render_as_batch=True)
    with context.begin_transaction():
        context.run_migrations()


async def run_migrations_online() -> None:
    settings = get_settings()
    url = settings.build_database_url()
    if settings.db_secret_arn:
        # Since #64 the URL carries no credentials: the app fetches them from the
        # rotating RDS secret per connection (app/db.py _connect, which also sets
        # TLS for rds.force_ssl). Connect the same way. Built from the bare URL,
        # asyncpg fell back to the container's OS user and no password, and the
        # first migration after #64 (0010) failed with "password authentication
        # failed for user \"app\"".
        from app.db import _connect

        connectable = create_async_engine(url, async_creator=_connect, poolclass=pool.NullPool)
    else:
        connectable = create_async_engine(url, poolclass=pool.NullPool)
    async with connectable.connect() as connection:
        await connection.run_sync(_run)
    await connectable.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    asyncio.run(run_migrations_online())
