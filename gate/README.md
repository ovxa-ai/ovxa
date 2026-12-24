# OVXA Gate

A door in front of a web system. It opens only for browsers it knows. Everyone else, including someone with a correct password or a brand-new exploit, never reaches the system.

It is for systems that are on the internet but are only used by people you know: an ERP, a file portal, an admin panel, an old server that no longer gets security fixes.

## How it works

1. **It learns.** Put it in front of the system. Nothing is blocked. When someone signs in with the system's own login, their browser quietly gets a key.
2. **You lock.** After a few working days, look at the list of browsers and press Lock.
3. **It stays shut.** Known browsers go straight in. Everyone else gets a closed door that says nothing about what is behind it.

A new device gets in with a one-time code from an owner, or asks at the door and an owner approves.

## Try it on your own computer

```sh
go build ./cmd/ovxa-gate
./ovxa-gate try -to http://localhost:8080     # the address of any web system you run
```

Open the link it prints. The system is then at `http://localhost:7080`.

## Put it in front of a real system

You need a Linux machine or container that can reach the system, and a public name such as `erp.example.com` that points to that machine.

```sh
sudo ./ovxa-gate install -site erp.example.com -to http://10.0.0.5:8080
```

or with Docker:

```sh
docker build -t ovxa-gate .
docker run -d --restart=always -p 80:80 -p 443:443 -p 8443:8443 -v ovxa:/data \
  ovxa-gate run -data /data -site erp.example.com -to http://10.0.0.5:8080
```

The certificate comes from Let's Encrypt. Use `-cert` and `-key` for your own, and restart after renewing it if you used `install`. Run `ovxa-gate run -h` for all options, including `-legacy-tls` for old systems, `-port` for Remote Desktop and other TCP services, and `-config` for several systems.

**Then close the way around.** Block direct access from the internet to the system itself. If it can still be reached at another address or port, the gate does nothing.

If you lose the owner's browser, run `ovxa-gate owner` on the server for a new one-time link.

## What it stops, and what it doesn't

Stops, for anyone without a known device:

- Using a hole in the system, known or not, because no request gets through.
- A stolen password.
- A session cookie copied to another network.
- A copied browser profile on another network, if the browser supports hardware keys (Chrome and Edge on Windows and Mac). See below.

Does not stop:

- Someone who controls a known device.
- A cookie copied by someone on the **same network**, for up to 12 hours after it was issued.
- A copied browser profile, when the browser has no hardware key.
- An attacker who already signed in with a stolen password **while the gate was learning**. That is why you review the list before locking.
- An attacker who is already inside your network or the system.
- Holes in VPN servers, firewalls and mail servers. The gate can't stand in front of those protocols.
- Anything through a window you opened for a program.

It is a poor fit for a site that the public has to reach.

`-port` is weaker than the web door: it opens for an internet address, so everyone behind the same address shares it.

### Hardware keys

The gate offers browsers a second key held in the device's security chip, using the W3C [Device Bound Session Credentials](https://www.w3.org/TR/dbsc/) protocol. Once a browser has one, its other key is not accepted from a new network without it. This was tested against Chrome 159 with the browser's software stand-in for the chip, not yet on a computer with a real one.

## Security design

- One program, one dependency outside Go's standard library (`golang.org/x/crypto`, for certificates).
- All a stranger can reach is [`serveOwn`](internal/gate/own.go), the door page, and the dashboard's sign-in.
- The dashboard is on its own port, so pages of the protected system can't act in it, even if that system is hacked. It has no password and no login cookie. The owner's browser signs every request.
- Passwords typed into the protected system pass through and are never stored or logged. While learning, the gate reads the user name from the login form to label the device.
- Keys and the device list are in the data folder. Back it up, and guard it like a password file.

Report a problem privately, as described in [SECURITY.md](../SECURITY.md). The gate has not had an independent security review yet.

## Develop

```sh
go test -race ./...
go test ./internal/gate -run xxx -fuzz FuzzPlainPath -fuzztime 30s
node e2e/run.mjs     # needs Docker and Playwright
```

The end-to-end test runs a real, outdated Grafana (8.3.0) with a real hole (CVE-2021-43798), uses the hole, locks the gate, and tries again.
