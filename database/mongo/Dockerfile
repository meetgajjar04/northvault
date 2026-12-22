# syntax=docker/dockerfile:1.7
# MongoDB with initial collections and indexes for the audit trail.

FROM mongo:7.0

COPY init/ /docker-entrypoint-initdb.d/
RUN chmod 0644 /docker-entrypoint-initdb.d/*.js
