{
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/23bf3288d87fd6d46b0f2ef6e7050b770839f5d6";
  outputs = { self, nixpkgs }: {
    devShells = nixpkgs.lib.genAttrs [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" "x86_64-darwin" ] (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in { default = pkgs.mkShell { packages = [ pkgs.nodejs_24 pkgs.pnpm ]; }; });
  };
}
