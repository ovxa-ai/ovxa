# syntax=docker/dockerfile:1
FROM rust:1.97-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY crates crates
COPY apps/api apps/api
COPY database database
COPY lab/scenarios lab/scenarios
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/src/target \
    cargo build --release --locked -p ovxa && cp target/release/ovxa /ovxa

FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /ovxa /usr/local/bin/ovxa
EXPOSE 4000
ENTRYPOINT ["ovxa"]
CMD ["serve"]
