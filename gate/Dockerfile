FROM golang:1.27 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /ovxa-gate ./cmd/ovxa-gate && mkdir /empty

FROM scratch
COPY --from=build /ovxa-gate /ovxa-gate
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build --chown=65532:65532 /empty /data
USER 65532:65532
VOLUME /data
EXPOSE 80 443 8443
ENTRYPOINT ["/ovxa-gate"]
CMD ["help"]
